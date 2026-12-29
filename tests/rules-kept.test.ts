import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import { projectOf } from '../src/api/home.ts'
import { listAttempts } from '../src/core/attempts.ts'
import { getChange } from '../src/core/changes.ts'
import { whysOf } from '../src/core/whys.ts'
import type { Detector } from '../src/core/detector.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import type { Freedom } from '../src/core/types.ts'
import {
    requireApp,
    setFocus,
    setFreedom,
    setRules,
} from '../src/core/registry.ts'
import { attemptFix, processIntent } from '../src/fix/index.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { heldOf, inPieces, keptOf, stoppedByRules } from '../src/fix/judge.ts'
import { namedBy } from '../src/fix/rules.ts'
import { without } from '../src/fix/narrow.ts'
import { type World, makeWorld } from './fixkit.ts'
import { git } from './kit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'
import { seedDb } from './seed.ts'
import { STUB_STATUS } from './stub-engine.ts'

const NAMES = ['express', 'marked', 'nanoid']

// Below the root, so that nothing is installed from it.
const LIST = 'api/requirements.txt'
const listing = NAMES.map((name) => `${name}==1.0.0\n`).join('')

const read = (text: string): Record<string, string> =>
    Object.fromEntries(
        text
            .split('\n')
            .filter(Boolean)
            .map((line) => line.split('==') as [string, string]),
    )

const MOVE = `for one in "$@"; do
    sed -i "s/^\${one%@*}==.*/\${one%@*}==\${one##*@}/" ${LIST}
done
`

const outdated: Detector = {
    id: 'deps/outdated',
    watcher: 'deps',
    title: 'Packages are up to date',
    applies: () => true,
    async run(app, ctx) {
        const listed = read((await ctx.readFile(join(app.path, LIST))) ?? '')
        const behind = Object.entries(listed)
            .filter(([, version]) => version === '1.0.0')
            .map(([name]) => name)
        if (behind.length === 0) return []
        return [
            {
                kind: 'outdated',
                subject: 'small',
                severity: 'info',
                title: `Update ${behind.length} building blocks`,
                detail: `Newer versions of ${behind.join(', ')} should not change how your app works.`,
                evidence: {
                    class: 'patch',
                    packages: behind.map((name) => ({
                        name,
                        current: '1.0.0',
                        target: '1.0.1',
                        coveredBy: null,
                    })),
                },
                fix: 'deterministic',
                recipe: {
                    commands: [
                        [
                            'sh',
                            'move.sh',
                            ...behind.map((name) => `${name}@1.0.1`),
                        ],
                    ],
                    allowedPaths: [LIST],
                },
            },
        ]
    },
}

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

async function updates(
    rules: string[],
    turns: Turn[] = [],
    freedom: Freedom = 'everything',
) {
    const w = (world = await makeWorld({
        detectors: [outdated],
        files: { 'package.json': '{}\n', [LIST]: listing, 'move.sh': MOVE },
    }))
    w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
    w.app = setFreedom(w.db, w.ctx, w.app, freedom)
    setRules(w.db, w.ctx, w.app, rules)
    const engine = scriptedEngine(...turns)
    w.env.engine = engine
    await w.scanAll()
    return { w, id: w.findingId(), engine }
}

const online = (w: World): Record<string, string> => read(w.online(LIST))

type Said = { rule: number; moved: number; how?: string }

const says = (broken: Said[]): Turn =>
    (() => ({
        broken: broken.map((one) => ({ how: '', ...one })),
    })) as unknown as Turn

const week = (usedPercent: number) => ({
    span: 'week' as const,
    usedPercent,
    spentUsd: null,
    resetsAt: '2027-01-01T00:00:00.000Z',
})

const MARKED = 'Never touch marked.'
const WORDY =
    'Never touch what turns my recipes into pages. They are written for the version I have.'

const queryEnv = (w: World) => ({
    ...w.env,
    version: '',
    configDir: w.env.configDir,
})
const pageOf = (w: World, id: string) => changeOf(queryEnv(w), id)

test('a rule that names a package keeps it out of the group, and the rest goes once read', async () => {
    const { w, id, engine } = await updates([MARKED], [says([])])
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(online(w)).toEqual({
        express: '1.0.1',
        marked: '1.0.0',
        nanoid: '1.0.1',
    })
    w.repo.git('fetch', '-q', 'origin')
    expect(w.repo.git('log', '-1', '--format=%B', 'origin/main')).toContain(
        'update 2 building blocks',
    )
    expect(engine.runs).toHaveLength(1)
    expect(getChange(w.db, id)).toMatchObject({
        what: 'Update 2 building blocks',
        why: 'Newer versions of express, nanoid should not change how your app works.',
    })
    expect(keptOf(listAttempts(w.db, id).at(-1)?.proofs ?? [])).toEqual([
        { names: 'marked', rule: MARKED },
    ])
})

test('what a rule keeps is neither tried again nor given to the AI again', async () => {
    const { w, id, engine } = await updates(
        [WORDY],
        [says([{ rule: 1, moved: 2 }]), says([])],
    )
    await attemptFix(w.env, id)
    expect(online(w).marked).toBe('1.0.0')
    expect(online(w).express).toBe('1.0.1')
    expect(engine.runs).toHaveLength(2)
    expect(engine.runs[0]?.access).toBe('read')
    git(w.repo.path, 'checkout', '-q', 'main')
    git(w.repo.path, 'pull', '-q')
    git(w.repo.path, 'commit', '-q', '--allow-empty', '-m', 'more')
    git(w.repo.path, 'push', '-q')
    w.db.query("UPDATE findings SET watch = 'none'").run()
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(engine.runs).toHaveLength(2)
})

test('a rule broken by what the AI mended keeps no package back', async () => {
    const { w, id } = await updates([WORDY])
    const app = requireApp(w.db, w.app.id)
    const finding = getFinding(w.db, id)!
    const mended = [{ name: 'agent', ok: true, detail: '', durationMs: 0 }]
    const stuck = await stoppedByRules(
        w.env,
        app,
        finding,
        mended,
        async () => ({
            broken: [{ rule: WORDY, how: '', parts: [] }],
            asks: null,
            costUsd: 0,
            proof: null,
        }),
    )
    expect(stuck?.kind).toBe('stop')
    expect(heldOf(w.db, app, finding)).toEqual([])
})

test('an app with no rule costs no AI', async () => {
    const { w, id, engine } = await updates([])
    await attemptFix(w.env, id)
    expect(online(w).marked).toBe('1.0.1')
    expect(engine.runs).toHaveLength(0)
})

test('signed out, a change its rules must be read for waits, and nothing is sent', async () => {
    const { w, id, engine } = await updates([WORDY])
    engine.status = async () => ({ ...STUB_STATUS, signedIn: false })
    const before = w.online(LIST)
    const result = await attemptFix(w.env, id)
    expect(result).toMatchObject({
        status: 'skipped',
        reason: 'the AI is not signed in',
    })
    expect(w.online(LIST)).toBe(before)
})

test('at the limit of the AI, the same change waits, and goes once there is room', async () => {
    const { w, id, engine } = await updates([WORDY], [says([])])
    seedDb(w.db, { allowance: [week(80)] })
    const before = w.online(LIST)
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(w.online(LIST)).toBe(before)
    expect(engine.runs).toHaveLength(0)
    seedDb(w.db, { allowance: [week(10)] })
    expect((await attemptFix(w.env, id)).status).toBe('merged')
})

test('an answer that cannot be used is a doubt: nothing is sent', async () => {
    const { w, id } = await updates([WORDY], [says([{ rule: 1, moved: 9 }])])
    const before = w.online(LIST)
    await attemptFix(w.env, id)
    expect(w.online(LIST)).toBe(before)
    expect(getChange(w.db, id).failure).toBe(
        'Your rules could not be read against this change, so nothing was changed.',
    )
})

test('a rule given while a change waits is kept when it is put online', async () => {
    const { w, id } = await updates([], [says([])], 'ask')
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    setRules(w.db, w.ctx, w.app, [MARKED])
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(online(w).express).toBe('1.0.0')
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', intent: 'fix' })
    await processIntent(w.env, id)
    expect(getFinding(w.db, id)?.state).toBe('proposed')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(online(w)).toMatchObject({ express: '1.0.1', marked: '1.0.0' })
})

test('why a change was turned down is kept by its next try, and by no other change', async () => {
    const { w, id } = await updates([], [says([])], 'ask')
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    setIntent(w.db, id, 'reject', {
        actor: 'user',
        now: w.clock.at,
        reason: MARKED,
    })
    await processIntent(w.env, id)
    expect(whysOf(w.db, id)).toEqual([MARKED])
    expect((await attemptFix(w.env, id, { force: true })).status).toBe(
        'proposed',
    )
    expect(keptOf(listAttempts(w.db, id).at(-1)?.proofs ?? [])).toEqual([
        { names: 'marked', rule: MARKED },
    ])
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(online(w)).toMatchObject({ express: '1.0.1', marked: '1.0.0' })
    expect(whysOf(w.db, 'another')).toEqual([])
})

const refuse = async (w: World, id: string, reason?: string) => {
    setIntent(w.db, id, 'reject', { actor: 'user', now: w.clock.at, reason })
    expect((await processIntent(w.env, id)).status).toBe('done')
}

const again = async (w: World, id: string) => {
    setIntent(w.db, id, 'fix', { actor: 'user', now: w.clock.at })
    expect((await processIntent(w.env, id)).status).toBe('done')
    return getFinding(w.db, id)?.state
}

test('a change turned down and asked for again comes back, whatever was said and with the AI away', async () => {
    for (const reason of [undefined, '', 'not now', WORDY]) {
        const { w, id, engine } = await updates([], [], 'ask')
        engine.status = async () => ({ ...STUB_STATUS, signedIn: false })
        await attemptFix(w.env, id)
        await refuse(w, id, reason)
        expect(await again(w, id)).toBe('proposed')
        setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
        await processIntent(w.env, id)
        expect(online(w).express).toBe('1.0.1')
        w.cleanup()
    }
})

test('a reason the AI reads as against all of it still brings it back, and it waits for a yes', async () => {
    const { w, id } = await updates(
        [],
        [
            says([
                { rule: 1, moved: 1 },
                { rule: 1, moved: 2 },
                { rule: 1, moved: 3 },
            ]),
        ],
        'ask',
    )
    await attemptFix(w.env, id)
    await refuse(w, id, 'too risky this week')
    setFreedom(w.db, w.ctx, w.app, 'everything')
    expect(await again(w, id)).toBe('proposed')
    expect(online(w).express).toBe('1.0.0')
    expect(getChange(w.db, id).failure).toBe(
        'It did not go online by itself: you said no to it before, so it waits for your yes.',
    )
})

test('a reason the AI reads as against one part leaves that part out', async () => {
    const { w, id } = await updates(
        [],
        [says([{ rule: 1, moved: 2 }]), says([])],
        'ask',
    )
    await attemptFix(w.env, id)
    await refuse(w, id, WORDY)
    expect(await again(w, id)).toBe('proposed')
    expect(keptOf(listAttempts(w.db, id).at(-1)?.proofs ?? [])).toEqual([
        { names: 'marked', rule: WORDY },
    ])
})

test('a rule of the app still waits for the AI after a no', async () => {
    const { w, id, engine } = await updates([WORDY], [says([])], 'ask')
    await attemptFix(w.env, id)
    await refuse(w, id, 'not now')
    setRules(w.db, w.ctx, w.app, ['Keep my prices in euros.'])
    seedDb(w.db, { allowance: [week(80)] })
    expect((await attemptFix(w.env, id, { force: true })).status).toBe(
        'skipped',
    )
    expect(engine.runs).toHaveLength(1)
})

test('what someone else added to a waiting change is read against the rules too', async () => {
    const { w, id, engine } = await updates(
        ['Keep the prices in euros.'],
        [
            says([]),
            says([{ rule: 1, moved: 0, how: 'It puts a price in dollars.' }]),
        ],
        'ask',
    )
    await attemptFix(w.env, id)
    const { branch } = getFinding(w.db, id) as { branch: string }
    const dir = w.kept()
    git(dir, 'checkout', '-q', branch)
    appendFileSync(join(dir, LIST), '# It costs 3 dollars\n')
    git(dir, 'commit', '-qam', 'more')
    git(dir, 'checkout', '-q', 'main')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(engine.runs.at(-1)?.prompt).toContain('It costs 3 dollars')
    expect(getFinding(w.db, id)?.state).toBe('needs_you')
    expect(getChange(w.db, id).failure).toBe(
        'The change went against your rule "Keep the prices in euros.", so nothing was changed. It puts a price in dollars.',
    )
    expect(online(w).express).toBe('1.0.0')
})

test('the code says a rule is broken only when it names what moved', () => {
    expect(namedBy('Never touch marked.', NAMES)).toEqual(['marked'])
    expect(namedBy("Don't update react or express", NAMES)).toEqual([])
    expect(namedBy('Never touch marked unless I say so', NAMES)).toEqual([])
    expect(namedBy('Never remove marked', NAMES)).toEqual([])
    expect(
        namedBy('Never touch marked. You may for a security problem.', NAMES),
    ).toEqual([])
})

test('a package named loosely is kept, whatever the code made of the rule', async () => {
    const { w, id, engine } = await updates(
        ['Never touch marked.js'],
        [says([{ rule: 1, moved: 2 }]), says([])],
    )
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(online(w)).toMatchObject({ express: '1.0.1', marked: '1.0.0' })
    expect(engine.runs[0]?.prompt).toContain('2. marked from 1.0.0 to 1.0.1')
    expect(engine.runs[0]?.prompt).toContain('+marked==1.0.1')
})

test('a rule given while a change waits is read on it, once for the same content', async () => {
    const { w, id, engine } = await updates([], [says([])], 'ask')
    await attemptFix(w.env, id)
    expect(engine.runs).toHaveLength(0)
    setRules(w.db, w.ctx, w.app, ['Never touch the prices file'])
    seedDb(w.db, { allowance: [week(80)] })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(online(w).express).toBe('1.0.0')
    expect(getChange(w.db, id).failure).toBe(ENDINGS.rulesUnread.failure)
    seedDb(w.db, { allowance: [week(10)] })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(online(w).express).toBe('1.0.1')
    expect(engine.runs).toHaveLength(1)
})

test('a rule given while the work runs stops what it forbids', async () => {
    const { w, id } = await updates(
        ['Keep the prices in euros.'],
        [
            (() => {
                setRules(w.db, w.ctx, w.app, [WORDY])
                return { broken: [] }
            }) as unknown as Turn,
            says([{ rule: 1, moved: 0, how: 'It changes your recipes.' }]),
        ],
    )
    await attemptFix(w.env, id)
    expect(online(w).express).toBe('1.0.0')
})

test('a rule nothing of the update can be made without keeps all of it, and asks nothing', async () => {
    const { w, id, engine } = await updates(
        ['Leave everything alone until June.'],
        [says([{ rule: 1, moved: 0 }])],
    )
    expect((await attemptFix(w.env, id)).status).toBe('parked')
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(online(w).express).toBe('1.0.0')
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(engine.runs).toHaveLength(1)
})

const left = (...commands: string[][]) =>
    without({ commands, allowedPaths: [] }, ['a', '@b/c'], ['a'])?.commands

test('a package is taken out of every shape of command', () => {
    expect(left(['npm', 'install', '--save-exact', 'a@2', '@b/c@2'])).toEqual([
        ['npm', 'install', '--save-exact', '@b/c@2'],
    ])
    expect(
        left(
            ['cargo', 'update', '--package', 'a@1', '--precise', '2'],
            ['cargo', 'add', '@b/c@2'],
        ),
    ).toEqual([['cargo', 'add', '@b/c@2']])
    expect(left(['go', 'get', 'a@2', '@b/c@2'], ['go', 'mod', 'tidy'])).toEqual(
        [
            ['go', 'get', '@b/c@2'],
            ['go', 'mod', 'tidy'],
        ],
    )
    expect(left(['uv', 'lock', '--upgrade-package', 'a==2'])).toBeUndefined()
    expect(left(['bun', 'update'])).toBeUndefined()
})

test('a group with a kept part, added to by someone, is still checked and asked again', async () => {
    const { w, id } = await updates([MARKED], [says([])], 'ask')
    await attemptFix(w.env, id)
    const { branch } = getFinding(w.db, id) as { branch: string }
    const dir = w.kept()
    git(dir, 'checkout', '-q', branch)
    appendFileSync(join(dir, LIST), '# a word\n')
    git(dir, 'commit', '-qam', 'more')
    git(dir, 'checkout', '-q', 'main')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    expect(await processIntent(w.env, id)).toMatchObject({
        ending: ENDINGS.othersAdded,
    })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(online(w)).toMatchObject({ express: '1.0.1', marked: '1.0.0' })
})

test('someone who moves what a rule keeps is told the rule, not that it was kept', async () => {
    const { w, id } = await updates([MARKED], [says([])], 'ask')
    await attemptFix(w.env, id)
    const { branch } = getFinding(w.db, id) as { branch: string }
    const dir = w.kept()
    git(dir, 'checkout', '-q', branch)
    const lists = join(dir, LIST)
    writeFileSync(
        lists,
        readFileSync(lists, 'utf8').replace('marked==1.0.0', 'marked==1.0.1'),
    )
    git(dir, 'commit', '-qam', 'more')
    git(dir, 'checkout', '-q', 'main')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    const told = await pageOf(w, id)
    expect(told.failure?.sentence).toBe(
        `The change went against your rule "${MARKED}", so nothing was changed. It moves marked to another version.`,
    )
    expect(told.kept).toEqual([])
    expect(online(w).marked).toBe('1.0.0')
})

test('an update whose parts are kept by two rules leaves the list and asks nothing', async () => {
    const { w, id, engine } = await updates([
        MARKED,
        'Never update express or nanoid.',
    ])
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(engine.runs).toHaveLength(0)
    const app = await projectOf(queryEnv(w), w.app.id)
    expect([app.needsYou, app.coming]).toEqual([[], []])
    expect(app.ruleKeeps).toEqual([
        'Holds back marked 1.0.1.',
        'Holds back express 1.0.1 and nanoid 1.0.1.',
    ])
})

test('a building block kept in two updates is named once, with its newest version', async () => {
    const { w } = await updates([MARKED])
    w.db
        .query(
            `INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, first_seen, last_seen)
         SELECT 'far', app_id, watcher, detector, kind, 'marked', severity, title, detail, replace(evidence, '1.0.1', '10.0.0'), fix, state, first_seen, last_seen FROM findings LIMIT 1`,
        )
        .run()
    const { ruleKeeps } = await projectOf(queryEnv(w), w.app.id)
    expect(ruleKeeps).toEqual(['Holds back marked 10.0.0.'])
})

const head = (path: string) => `diff --git a/${path} b/${path}`

test('a change too long for one reading names its file in every piece', () => {
    const patch = `${head('a.txt')}\n+short\n${head('data/prices.json')}\n${'+1\n'.repeat(50_000)}`
    const pieces = inPieces(patch)
    expect(pieces).toHaveLength(3)
    expect(pieces[0]).toBe(patch.slice(0, 60_000))
    for (const piece of pieces.slice(1))
        expect(piece.split('\n')[0]).toBe(head('data/prices.json'))
    expect(inPieces('')).toEqual([''])
})
