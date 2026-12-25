import { afterEach, expect, test } from 'bun:test'
import {
    lstatSync,
    readFileSync,
    readdirSync,
    readlinkSync,
    renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { OWN_WAITING, projectOf } from '../src/api/home.ts'
import { listFindings } from '../src/api/queries.ts'
import type { Ctx } from '../src/core/ctx.ts'
import { dryCtx } from '../src/core/dry.ts'
import type { Detector } from '../src/core/detector.ts'
import { listAttempts } from '../src/core/attempts.ts'
import { changeState } from '../src/core/changes.ts'
import { getFinding, setIntent, upsertDetected } from '../src/core/finding.ts'
import {
    adopt,
    onlineState,
    ownWorkWaiting,
    refreshApp,
} from '../src/core/online.ts'
import { addApp, listApps, ownFolder } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { syncClone } from '../src/fix/clone.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { gitOut } from '../src/fix/git.ts'
import { attemptFix, processIntent } from '../src/fix/index.ts'
import { deleteRemoteBranch, pushBranch } from '../src/fix/publish.ts'
import { dedupe, findingIdOf } from '../src/review/dedupe.ts'
import { subjectOf } from '../src/review/identity.ts'
import type { ReviewItem } from '../src/review/types.ts'
import {
    type World,
    type WorldOptions,
    makeWorld,
    noLicense,
    staleVersion,
} from './fixkit.ts'
import { git, makeRepo } from './kit.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

async function world(options: WorldOptions = {}): Promise<World> {
    const w = await makeWorld({ ownerCheckedOut: true, ...options })
    cleanups.push(() => w.cleanup())
    return w
}

const app = (w: World) => listApps(w.db)[0]!

async function look(w: World): Promise<void> {
    w.clock.at = new Date(w.clock.at.getTime() + 24 * 3_600_000)
    await scan(w.db, w.ctx, listApps(w.db), {
        detectors: w.detectors,
        home: w.env.home,
    })
}

const project = (w: World) => projectOf({ ...w.env, version: '1' }, app(w).id)

// Someone else, on another computer, changes what is online.
function elsewhere(
    w: World,
    files: Record<string, string>,
    branch = 'main',
): string {
    const other = makeRepo({ name: 'other' })
    cleanups.push(() => other.cleanup())
    other.git('fetch', '-q', w.repo.remotePath as string, branch)
    other.git('reset', '-q', '--hard', 'FETCH_HEAD')
    const sha = other.commit('feat: from elsewhere', files)
    other.git('push', '-q', w.repo.remotePath as string, `HEAD:${branch}`)
    return sha
}

const bare = (w: World, ...args: string[]): string =>
    git(w.repo.remotePath as string, ...args)

function bytes(path: string): string {
    const out: string[] = []
    const walk = (dir: string): void => {
        for (const name of readdirSync(dir).toSorted()) {
            const at = join(dir, name)
            const stat = lstatSync(at)
            if (stat.isDirectory()) walk(at)
            else
                out.push(
                    `${at} ${stat.mode} ${stat.isSymbolicLink() ? readlinkSync(at) : Bun.hash(readFileSync(at))}`,
                )
        }
    }
    walk(path)
    return out.join('\n')
}

// One finding for each version, as the real tool has one for each package.
const behind: Detector = {
    ...staleVersion(),
    async run(found, ctx) {
        const [raw] = await staleVersion().run(found, ctx, null as never)
        if (!raw) return []
        return [{ ...raw, subject: raw.detail }]
    },
}

const notes: Detector = {
    id: 'deps/notes',
    watcher: 'deps',
    title: 'Notes are kept',
    applies: () => true,
    async run(found, ctx) {
        if ((await ctx.readFile(join(found.path, 'NOTES'))) !== null) return []
        return [
            {
                kind: 'no-notes',
                subject: 'NOTES',
                severity: 'low',
                title: 'No notes',
                detail: 'There are no notes.',
                evidence: null,
                fix: 'none',
            },
        ]
    },
}

test('changes follow one another from what is online, the folder untouched to the byte', async () => {
    const w = await world({ detectors: [behind] })
    w.repo.write('latest.txt', '9.9.9\n')
    const before = bytes(w.repo.path)

    for (const version of ['1.0.1', '1.0.2', '1.0.3']) {
        if (version !== '1.0.1') elsewhere(w, { 'latest.txt': `${version}\n` })
        await look(w)
        const [found] = listFindings(w.db, {})
        const id = found!.id
        expect(getFinding(w.db, id)?.detail).toContain(version)
        expect(await attemptFix(w.env, id)).toMatchObject({ status: 'merged' })
        expect(w.online('VERSION')).toBe(version)
    }

    expect(app(w).path).not.toBe(w.repo.path)
    expect(ownFolder(w.db, app(w).id)).toBe(w.repo.path)
    expect(bytes(w.repo.path)).toBe(before)
})

test('with no place online, only what was saved in the folder is read', async () => {
    const w = await world({ detectors: [staleVersion()] })
    w.repo.git('remote', 'remove', 'origin')
    w.repo.commit('chore: up to date', { 'latest.txt': '1.0.0\n' })
    w.repo.write('latest.txt', '2.0.0\n')
    await look(w)
    expect(listFindings(w.db, {})).toEqual([])

    w.repo.commit('chore: a newer version is out')
    await look(w)
    expect(getFinding(w.db, w.findingId())?.detail).toContain('2.0.0')
    expect(app(w).path).toBe(w.repo.path)
})

test('work saved in the folder and not online is left alone, and the page says so', async () => {
    const w = await world({ detectors: [staleVersion()] })
    await look(w)
    expect(await ownWorkWaiting(w.db, w.ctx, app(w))).toBe(false)

    w.repo.commit('feat: not sent', { 'latest.txt': '5.0.0\n' })
    await look(w)
    expect(getFinding(w.db, w.findingId())?.detail).toContain('1.0.1')
    expect((await project(w)).notes).toEqual([OWN_WAITING])

    w.repo.git('push', '-q', 'origin', 'main')
    await look(w)
    expect((await project(w)).notes).toEqual([])
    expect(getFinding(w.db, w.findingId())?.detail).toContain('5.0.0')
})

test('out of reach: the last copy is looked at, nothing is sent, the line says when it tries again', async () => {
    const w = await world({ detectors: [staleVersion()] })
    await look(w)
    const id = w.findingId()
    const remote = w.repo.remotePath as string
    w.repo.commit('feat: not sent', { 'latest.txt': '5.0.0\n' })
    expect((await project(w)).notes).toEqual([OWN_WAITING])
    renameSync(remote, `${remote}.away`)

    w.clock.at = new Date(w.clock.at.getTime() + 60_000)
    expect(await refreshApp(w.db, w.ctx, app(w))).toBe('unreachable')
    expect((await project(w)).notes).toEqual([])
    expect((await project(w)).trouble).toBe(
        'Your app online could not be reached. Nothing is sent; it tries again once maintain is running.',
    )
    expect(
        (
            await projectOf(
                { ...w.env, ctx: dryCtx(w.ctx), version: '1' },
                app(w).id,
            )
        ).trouble,
    ).toBe(
        'Your app online could not be reached. Nothing is sent in a dry run.',
    )
    const first = onlineState(w.db, app(w).id)?.retryAt as string
    expect(Date.parse(first) - w.clock.at.getTime()).toBe(10 * 60_000)
    for (const need of ['recent', 'now', 'pressed'] as const)
        expect(await refreshApp(w.db, w.ctx, app(w), need)).toBe('unreachable')
    expect(onlineState(w.db, app(w).id)?.retryAt).toBe(first)
    w.clock.at = new Date(first)
    expect(await refreshApp(w.db, w.ctx, app(w))).toBe('unreachable')
    expect(Date.parse(onlineState(w.db, app(w).id)?.retryAt as string)).toBe(
        w.clock.at.getTime() + 30 * 60_000,
    )

    await look(w)
    expect(getFinding(w.db, id)?.state).toBe('open')
    const result = await attemptFix(w.env, id)
    expect(result).toMatchObject({ status: 'parked' })
    expect(getFinding(w.db, id)?.attempts).toBe(0)
    expect((await project(w)).trouble).toContain('could not be reached')

    renameSync(`${remote}.away`, remote)
    expect(await refreshApp(w.db, w.ctx, app(w), 'pressed')).toBeNull()
    expect((await project(w)).trouble).not.toBe(ENDINGS.unreachable.failure)
    expect(onlineState(w.db, app(w).id)?.problem).toBeNull()
})

test('the switch brings nothing back: repaired online is closed, open keeps its history', async () => {
    const w = await world({ detectors: [staleVersion(), notes, noLicense] })
    w.repo.git('rm', '-q', 'LICENSE')
    w.repo.commit('chore: no licence yet')
    w.repo.git('push', '-q', 'origin', 'main')
    await w.scanAll()
    const before = listFindings(w.db, { state: 'all' })
    const stale = before.find((f) => f.detector === 'deps/outdated')!
    const open = before.find((f) => f.detector === 'deps/notes')!
    const licence = before.find((f) => f.detector === 'hygiene/no-license')!
    elsewhere(w, { VERSION: '1.0.1\n', LICENSE: 'MIT\n' })

    await look(w)

    // Repaired online only: the folder still lacks it.
    expect(getFinding(w.db, licence.id)?.state).toBe('resolved')

    expect(getFinding(w.db, stale.id)?.state).toBe('resolved')
    const kept = getFinding(w.db, open.id)!
    expect([kept.state, kept.firstSeen]).toEqual(['open', open.firstSeen])
    expect(listFindings(w.db, { state: 'all' })).toHaveLength(before.length)
})

test('a renamed, then deleted, default branch is followed, then said once', async () => {
    const w = await world()
    await look(w)
    bare(w, 'branch', '-m', 'main', 'trunk')
    bare(w, 'symbolic-ref', 'HEAD', 'refs/heads/trunk')
    expect(await refreshApp(w.db, w.ctx, app(w), 'now')).toBeNull()
    expect(app(w).defaultBranch).toBe('trunk')
    expect((await project(w)).notes).toContain(
        'The main version of your app got a new name online; the agent follows it.',
    )

    bare(w, 'branch', 'side', 'trunk')
    bare(w, 'symbolic-ref', 'HEAD', 'refs/heads/nowhere')
    bare(w, 'update-ref', '-d', 'refs/heads/trunk')
    expect(await refreshApp(w.db, w.ctx, app(w), 'now')).toBe('gone')
    expect((await project(w)).trouble).toContain(
        'is no longer where it is kept online',
    )
})

test('a history rewritten online is followed, and a prepared change brings nothing back', async () => {
    const w = await world({
        detectors: [staleVersion()],
        config: '[verify]\ncommand = "sh test.sh"\n[policy]\nmode = "propose"\n',
    })
    elsewhere(w, { 'secret.txt': 'TEST\n' })
    await look(w)
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('proposed')

    const other = makeRepo({ name: 'rewriter' })
    cleanups.push(() => other.cleanup())
    other.git('fetch', '-q', w.repo.remotePath as string, 'main')
    other.git('reset', '-q', '--hard', 'FETCH_HEAD~1')
    other.git('push', '-q', '--force', w.repo.remotePath as string, 'HEAD:main')

    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)

    expect(() => w.online('secret.txt')).toThrow()
    expect((await project(w)).notes).toContain(
        'The history of your app online was rewritten; the agent works on what is there now.',
    )
})

test('a copy too slow to make waits, and is not tried again before its time', async () => {
    const w = await world()
    let tries = 0
    const slow: Ctx = {
        ...w.ctx,
        exec: async (cmd, args, options) => {
            if (!args.includes('clone')) return w.ctx.exec(cmd, args, options)
            tries++
            return { code: 1, stdout: '', stderr: 'killed', timedOut: true }
        },
    }
    expect(await adopt(w.db, slow, w.env.home, app(w))).toBeNull()
    expect(await adopt(w.db, slow, w.env.home, app(w))).toBeNull()
    expect(tries).toBe(1)
    expect(onlineState(w.db, app(w).id)?.problem).toBe('slow')
    expect((await project(w)).trouble).toContain('is very large')
})

test('nothing is pushed over, or deleted from, work someone else added', async () => {
    const w = await world()
    const { dir, baseRef } = await syncClone(w.env, app(w))
    w.withRemote()
    const remote = { ...app(w), remote: 'TEST/app' }
    // Committed as the tool commits.
    const tool = (args: string[], input?: string) =>
        gitOut(w.env, dir, args, { input })
    const branchAt = (branch: string, sha: string) =>
        tool(['update-ref', `refs/heads/${branch}`, sha])
    const own = async (text: string) => {
        const blob = await tool(['hash-object', '-w', '--stdin'], text)
        const listed = (await tool(['ls-tree', baseRef]))
            .split('\n')
            .map((line) =>
                line.endsWith('\tVERSION') ?
                    `100644 blob ${blob}\tVERSION`
                :   line,
            )
        const tree = await tool(['mktree'], `${listed.join('\n')}\n`)
        await branchAt(
            'maintain/x',
            await tool(['commit-tree', tree, '-p', baseRef, '-m', 'fix: it']),
        )
    }
    const push = () => pushBranch(w.env, remote, dir, 'maintain/x')
    await own('2\n')
    expect(await push()).toEqual({ branch: 'maintain/x' })
    await own('3\n')
    expect(await push()).toEqual({ branch: 'maintain/x' })

    const theirs = elsewhere(w, { 'theirs.txt': 'TEST\n' }, 'maintain/x')
    await own('4\n')
    expect(await push()).toEqual({ branch: 'maintain/x-2' })
    await deleteRemoteBranch(w.env, remote, dir, 'maintain/x')
    expect(bare(w, 'rev-parse', 'maintain/x')).toBe(theirs)

    // Added between the check and the push: the push itself refuses.
    await own('5\n')
    let added: string | null = null
    w.hooks.afterExec = (_, args) => {
        if (added || !args.includes('--format=%ce')) return
        added = elsewhere(w, { 'late.txt': 'TEST\n' }, 'maintain/x-2')
    }
    await branchAt('maintain/x-2', 'refs/heads/maintain/x')
    const last = await pushBranch(w.env, remote, dir, 'maintain/x-2')
    w.hooks.afterExec = undefined
    expect(last).toEqual({ branch: 'maintain/x-2-2' })
    expect(bare(w, 'rev-parse', 'maintain/x-2')).toBe(added!)

    await deleteRemoteBranch(w.env, remote, dir, 'maintain/x-2-2')
    expect(bare(w, 'for-each-ref', 'refs/heads/maintain/x-2-2')).toBe('')
})

test('adding a folder twice is still one app', async () => {
    const w = await world()
    await look(w)
    const again = await addApp(w.db, w.ctx, w.repo.path)
    expect(again.app.id).toBe(app(w).id)
    expect(listApps(w.db)).toHaveLength(1)
})

test('a problem back after its repair is open again once what is online has moved', async () => {
    const first = staleVersion()
    let lags = false
    let reported: Awaited<ReturnType<Detector['run']>> = []
    const stubborn: Detector = {
        ...first,
        async run(found, ctx, known) {
            const now = await first.run(found, ctx, known)
            if (now.length > 0) reported = now
            return lags ? reported : now
        },
    }
    const w = await world({ detectors: [stubborn] })
    await look(w)
    const id = w.findingId()
    expect(await attemptFix(w.env, id)).toMatchObject({ status: 'merged' })

    lags = true
    await look(w)
    expect(getFinding(w.db, id)?.state).toBe('merged')
    lags = false

    elsewhere(w, { VERSION: '1.0.0\n' })
    await look(w)
    const back = getFinding(w.db, id)!
    expect([back.state, back.attempts, back.hold]).toEqual(['open', 0, false])
    expect(changeState(w.db, back)).toBe('planned')
    expect(listAttempts(w.db, id)).toHaveLength(0)

    // Repaired again, then the history is rewritten without the repair.
    const before = bare(w, 'rev-parse', 'main').trim()
    expect(await attemptFix(w.env, id)).toMatchObject({ status: 'merged' })
    bare(w, 'update-ref', 'refs/heads/main', before)
    await look(w)
    expect(getFinding(w.db, id)?.state).toBe('open')
})

test('an undone change stays undone, whatever moves online', async () => {
    const w = await world({ detectors: [staleVersion()] })
    await look(w)
    const id = w.findingId()
    expect(await attemptFix(w.env, id)).toMatchObject({ status: 'merged' })
    setIntent(w.db, id, 'undo', { actor: 'user', now: w.clock.at })
    expect(await processIntent(w.env, id)).toMatchObject({ status: 'done' })

    for (const note of ['one', 'two']) {
        elsewhere(w, { NOTES: `${note}\n` })
        await look(w)
    }

    const kept = getFinding(w.db, id)!
    expect([kept.state, kept.hold]).toEqual(['open', true])
    expect(changeState(w.db, kept)).toBe('undone')
})

test('a review reports a repaired bug again only once what is online has moved past it', async () => {
    const w = await world()
    const item = { file: 'a.ts', quote: 'return 1 / 0' } as ReviewItem
    const id = findingIdOf(app(w).id, 'bugs', item)
    upsertDetected(
        w.db,
        app(w).id,
        'review',
        'review/bugs',
        {
            kind: 'bug',
            subject: subjectOf(item.file, item.quote),
            severity: 'medium',
            title: 'Divides by zero',
            detail: 'It does.',
            evidence: { ...item },
            fix: 'agent',
        },
        w.clock.at,
    )
    const merged = (past: Set<string>) =>
        dedupe(w.db, app(w).id, 'bugs', [item], w.clock.at, {}, past)

    expect(merged(new Set())).toEqual([])
    expect(merged(new Set([id]))).toEqual([{ item, id, reopen: false }])
})
