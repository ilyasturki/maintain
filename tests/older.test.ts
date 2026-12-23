import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getChange } from '../src/core/changes.ts'
import type { Detector } from '../src/core/detector.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import { wentBack } from '../src/detectors/ci/bot-pr-versions.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { attemptFix, processIntent } from '../src/fix/index.ts'
import { type World, makeWorld } from './fixkit.ts'
import { git } from './kit.ts'

// Below the root, so that nothing is installed from it.
const LIST = 'api/requirements.txt'
const NEWEST: Record<string, string[]> = {
    dayjs: ['1.11.23'],
    nanoid: ['3.3.20', '6.0.2'],
}
const MOVE = `for one in "$@"; do
    sed -i "s/^\${one%@*}==.*/\${one%@*}==\${one##*@}/" ${LIST}
done
`
const majorOf = (version: string): string => version.split('.')[0] as string

const outdated: Detector = {
    id: 'deps/outdated',
    watcher: 'deps',
    title: 'Packages are up to date',
    applies: () => true,
    async run(app, ctx) {
        const listed = ((await ctx.readFile(join(app.path, LIST))) ?? '')
            .split('\n')
            .filter(Boolean)
            .map((line) => line.split('==') as [string, string])
        const plan = (subject: string, major: boolean) => {
            const moves = listed.flatMap(([name, current]) => {
                const target = NEWEST[name]?.find(
                    (version) =>
                        (majorOf(version) !== majorOf(current)) === major
                        && Bun.semver.order(version, current) > 0,
                )
                return target ? [{ name, current, target }] : []
            })
            if (moves.length === 0) return []
            return [
                {
                    kind: 'outdated',
                    subject,
                    severity: 'info' as const,
                    title: `Update ${moves.map(({ name }) => name).join(', ')}`,
                    detail: `Newer versions of ${moves.map(({ name }) => name).join(', ')}.`,
                    evidence: {
                        class: major ? 'major' : 'minor',
                        packages: moves.map((move) => ({
                            ...move,
                            coveredBy: null,
                        })),
                    },
                    fix: 'deterministic' as const,
                    recipe: {
                        commands: [
                            [
                                'sh',
                                'move.sh',
                                ...moves.map(
                                    ({ name, target }) => `${name}@${target}`,
                                ),
                            ],
                        ],
                        allowedPaths: [LIST],
                    },
                },
            ]
        }
        return [...plan('small', false), ...plan('major', true)]
    },
}

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

async function updates(listing: string) {
    const w = (world = await makeWorld({
        detectors: [outdated],
        files: { 'package.json': '{}\n', [LIST]: listing, 'move.sh': MOVE },
    }))
    w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
    w.app = setFreedom(w.db, w.ctx, w.app, 'ask')
    await w.scanAll()
    const idOf = (subject: string) =>
        w.db
            .query<{ id: string }, [string]>(
                'SELECT id FROM findings WHERE subject = ?',
            )
            .get(subject)?.id as string
    const yes = async (id: string) => {
        setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
        return await processIntent(w.env, id)
    }
    return { w, small: idOf('small'), major: idOf('major'), yes }
}

test('an update made again takes no package back to what it was planned at', async () => {
    const { w, small, major, yes } = await updates(
        'dayjs==1.11.0\nnanoid==3.3.0\n',
    )
    await attemptFix(w.env, major)
    await attemptFix(w.env, small)
    await yes(major)
    expect(w.online(LIST)).toBe('dayjs==1.11.0\nnanoid==6.0.2')
    await yes(small)
    expect(getFinding(w.db, small)).toMatchObject({
        state: 'open',
        intent: 'fix',
    })
    await processIntent(w.env, small)
    expect(getFinding(w.db, small)).toMatchObject({
        state: 'proposed',
        title: 'Update dayjs',
    })
    await yes(small)
    expect(w.online(LIST)).toBe('dayjs==1.11.23\nnanoid==6.0.2')
})

test('an update with nothing left to do leaves the list', async () => {
    const { w, small, major, yes } = await updates('nanoid==3.3.0\n')
    await attemptFix(w.env, major)
    await attemptFix(w.env, small)
    await yes(major)
    await yes(small)
    await processIntent(w.env, small)
    expect(w.online(LIST)).toBe('nanoid==6.0.2')
    expect(getFinding(w.db, small)).toMatchObject({
        state: 'resolved',
        mergedSha: null,
    })
})

test('a change that takes a package back is refused, whoever added it', async () => {
    const { w, small, yes } = await updates('dayjs==1.11.0\nleft==2.0.0\n')
    await attemptFix(w.env, small)
    const { branch } = getFinding(w.db, small) as { branch: string }
    const dir = w.kept()
    git(dir, 'checkout', '-q', branch)
    writeFileSync(join(dir, LIST), 'dayjs==1.11.23\nleft==1.0.0\n')
    git(dir, 'commit', '-qam', 'more')
    git(dir, 'checkout', '-q', 'main')
    await yes(small)
    expect(w.online(LIST)).toBe('dayjs==1.11.0\nleft==2.0.0')
    expect(getChange(w.db, small).failure).toBe(ENDINGS.older.failure)
})

const back = (before: string[], after: string[]): boolean =>
    wentBack(new Map([['a', before]]), new Map([['a', after]])).length > 0

test('only a package kept in one version can be said to go back', () => {
    expect(back(['6.0.2'], ['3.3.20'])).toBe(true)
    expect(back(['^6.0.2'], ['^3.3.20'])).toBe(true)
    expect(back(['3.3.0'], ['3.3.20'])).toBe(false)
    expect(back(['6.0.2'], ['3.3.20', '6.1.0'])).toBe(false)
    expect(back(['3.0.0', '6.0.2'], ['3.3.20'])).toBe(false)
    expect(back(['workspace:*'], ['1.0.0'])).toBe(false)
    expect(back(['2.0.0'], [])).toBe(false)
})
