import { jobPrompt } from '../src/jobs/agent.ts'
import { reviewPrompt } from '../src/review/prompts.ts'
import { checksId } from '../src/core/checks.ts'
import { afterEach, expect, test } from 'bun:test'
import { git } from './kit.ts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import {
    answerQuestion,
    changeState,
    createRequest,
    getChange,
    openQuestion,
} from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { setFocus, setFreedom, setRules } from '../src/core/registry.ts'
import { keepRefusal, refusedBy } from '../src/fix/judge.ts'
import { lookAtChecks } from '../src/fix/checks.ts'
import { attemptFix, processIntent, processQueue } from '../src/fix/index.ts'
import { recoverInterrupted } from '../src/fix/recover.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import {
    type World,
    type WorldOptions,
    makeWorld,
    proofNames,
    snapshot,
} from './fixkit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'

const sandboxed = test.skipIf(
    !(await sandboxAvailable(realCtx({ quiet: true }))),
)

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

async function ask(
    text: string,
    turns: Turn[],
    options: WorldOptions = {},
    rules: string[] = [],
) {
    const w = (world = await makeWorld({ detectors: [], ...options }))
    if (rules.length > 0) setRules(w.db, w.ctx, w.app, rules)
    const engine = scriptedEngine(...turns)
    w.env.engine = engine
    const id = createRequest(w.db, w.app.id, text, w.clock.at)
    const state = () => {
        const finding = getFinding(w.db, id)
        return finding && changeState(w.db, finding)
    }
    return { w, id, engine, state }
}

const write = (cwd: string, name: string, text: string): void =>
    writeFileSync(join(cwd, name), text)

test('a failed check goes back to the agent with its output, until it passes', async () => {
    const { w, id, engine } = await ask(
        'Add a search box',
        [
            ({ cwd }) => {
                write(cwd, 'search.js', 'one\n')
                write(cwd, 'tests/passing.txt', '1\n')
                return {}
            },
            ({ cwd }) => {
                write(cwd, 'tests/passing.txt', '4\n')
                return { plan: 'Add a search box above the list' }
            },
        ],
        { globalConfig: '[policy]\nagentAutoMerge = true\n' },
    )
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(engine.runs).toHaveLength(2)
    expect(engine.runs[1]?.prompt).toContain(
        'fewer tests pass than at baseline (1 against 3)',
    )
    expect(engine.runs[1]?.resume).toBe('talk-1')
    const names = proofNames(w.db, id)
    expect(names.map((p) => p.name)).toContain('try-again')
    expect(names.every((p) => p.ok || p.level === 'not-run')).toBe(true)
    expect(getChange(w.db, id)).toMatchObject({
        what: 'Add a search box above the list',
        failure: null,
        resume: null,
    })
})

test('after three returns the change ends as tried, with nothing altered', async () => {
    const { w, id, engine, state } = await ask('Break it', [
        ({ cwd }) => {
            write(cwd, 'test.sh', 'echo "the menu is empty"; exit 1\n')
            return {}
        },
    ])
    const before = snapshot(w.repo.path)
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect(engine.runs).toHaveLength(4)
    expect(engine.runs[3]?.prompt).toContain('the menu is empty')
    expect(state()).toBe('tried')
    expect(getChange(w.db, id).failure).toBe(
        'The checks failed after the change, so nothing was changed.',
    )
    expect(snapshot(w.repo.path)).toBe(before)
})

test('the agent is not asked again once the allowance is gone', async () => {
    const { w, id, engine, state } = await ask(
        'Break it',
        [
            ({ cwd }) => {
                write(cwd, 'test.sh', 'exit 1\n')
                return {}
            },
        ],
        { globalConfig: '[review]\nbudgetUsdPerBuild = 0.11\n' },
    )
    await attemptFix(w.env, id)
    expect(engine.runs).toHaveLength(1)
    expect(state()).toBe('tried')
})

test('a question keeps the work, and its answer resumes it', async () => {
    const { w, id, engine, state } = await ask('Add a colour theme', [
        ({ cwd }) => {
            write(cwd, 'theme.css', 'half\n')
            return {
                status: 'needs_human',
                question: 'Which colour do you want?',
                answers: ['Blue', 'Green', 'Blue'],
            }
        },
        ({ cwd }) => {
            const half = readFileSync(join(cwd, 'theme.css'), 'utf8')
            write(cwd, 'theme.css', `${half}green\n`)
            return {}
        },
    ])
    expect((await attemptFix(w.env, id)).status).toBe('needs_you')
    expect(state()).toBe('question')
    const question = openQuestion(w.db, id)
    expect(question).toMatchObject({
        text: 'Which colour do you want?',
        options: ['Blue', 'Green'],
    })
    answerQuestion(w.db, id, question?.id ?? 0, 'Green', w.clock.at)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    const second = engine.runs[1]
    expect(second?.resume).toBe('talk-1')
    expect(second?.prompt).toContain('Answer: Green')
    expect(second?.prompt).toContain('You already worked on this')
    const branch = getFinding(w.db, id)?.branch
    expect(git(w.kept(), 'show', `${branch}:theme.css`)).toBe('half\ngreen')
})

test('a question is still asked when the work cannot be taken', async () => {
    const { w, id, state } = await ask('Add a colour theme', [
        ({ cwd }) => {
            Bun.spawnSync(['git', 'init', '-q', 'inner'], { cwd })
            write(cwd, 'inner/file', 'x\n')
            return {
                status: 'needs_human',
                question: 'Which colour do you want?',
                answers: ['Blue', 'Green'],
            }
        },
    ])
    expect((await attemptFix(w.env, id)).status).toBe('needs_you')
    expect(state()).toBe('question')
})

test('work cut by a stop is found again at the next start', async () => {
    const stop = new AbortController()
    const { w, id, engine } = await ask('Add a page', [
        ({ cwd }) => {
            write(cwd, 'page.html', 'half\n')
            stop.abort()
            return {}
        },
        ({ cwd }) => {
            expect(existsSync(join(cwd, 'page.html'))).toBe(true)
            return {}
        },
    ])
    expect(
        (await attemptFix({ ...w.env, signal: stop.signal }, id)).status,
    ).toBe('parked')
    recoverInterrupted(w.env)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(engine.runs[1]?.resume).toBe('talk-1')
})

test("the owner's rules are in the trusted part, and a change that breaks one is stopped", async () => {
    const rule = 'Never touch the legal folder'
    const { w, id, engine, state } = await ask(
        'Shorten the terms',
        [
            ({ cwd }) => {
                write(cwd, 'legal/terms.md', 'short\n')
                return {}
            },
        ],
        { files: { 'legal/terms.md': 'long\n' } },
        [rule],
    )
    await attemptFix(w.env, id)
    const prompt = engine.runs[0]?.prompt ?? ''
    expect(prompt.indexOf(rule)).toBeGreaterThan(0)
    expect(prompt.indexOf(rule)).toBeLessThan(prompt.indexOf('<proposal>\n'))
    expect(state()).toBe('tried')
    expect(getChange(w.db, id).failure).toBe(
        `The change went against your rule "${rule}", so nothing was changed. It changes terms.md.`,
    )
})

test('what the AI made is read against the rules, and goes back to it with what breaks one', async () => {
    const rule = 'Keep the prices in euros'
    const reads: string[] = []
    const { w, id, engine } = await ask(
        'Add a delivery price',
        [
            ({ cwd }) => {
                write(cwd, 'price.txt', '3 dollars\n')
                return {}
            },
            ({ prompt }) => {
                reads.push(prompt)
                return {
                    broken: [
                        {
                            rule: 1,
                            moved: 0,
                            how: 'It puts the delivery price in dollars.',
                        },
                    ],
                } as never
            },
            ({ cwd }) => {
                write(cwd, 'price.txt', '3 euros\n')
                return {}
            },
            ({ prompt }) => {
                reads.push(prompt)
                return { broken: [] } as never
            },
        ],
        {},
        [rule],
    )
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(reads[0]).toContain('+3 dollars')
    expect(engine.runs[2]?.prompt).toContain(
        'It puts the delivery price in dollars.',
    )
    expect(reads[1]).toContain('+3 euros')
    expect(
        listAttempts(w.db, id)
            .at(-1)
            ?.proofs.find(({ name }) => name === 'gate:rules')?.ok,
    ).toBe(true)
})

test('what was refused once for a rule waits for a yes when a later reading lets it through', async () => {
    const rule = 'Keep the prices in euros'
    const against = { rule: 1, moved: 0, how: 'It uses dollars.' }
    const { w, id } = await ask(
        'Add a delivery price',
        [
            ({ cwd }) => {
                write(cwd, 'price.txt', '3 dollars\n')
                return {}
            },
            () => ({ broken: [against] }) as never,
            ({ cwd }) => {
                write(cwd, 'price.txt', 'only 3 dollars\n')
                return {}
            },
            () => ({ broken: [] }) as never,
        ],
        {},
        [rule],
    )
    w.app = setFocus(w.db, w.ctx, w.app, 'build')
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(getChange(w.db, id).failure).toBe(
        `It did not go online by itself: an earlier try went against your rule "${rule}", so it waits for your yes.`,
    )
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(w.online('price.txt')).toBe('only 3 dollars')

    const other = createRequest(w.db, w.app.id, 'Say it again', w.clock.at)
    expect(refusedBy(w.db, w.app, id)).toBeNull()
    keepRefusal(w.env, { id: other, appId: w.app.id }, rule)
    expect(refusedBy(w.db, w.app, other)).toBe(rule)
    setRules(w.db, w.ctx, w.app, [])
    expect(refusedBy(w.db, w.app, other)).toBeNull()
})

test('an app whose checks already fail has them repaired before an update', async () => {
    const { staleVersion } = await import('./fixkit.ts')
    const w = (world = await makeWorld({
        detectors: [staleVersion()],
        files: { 'test.sh': 'exit 1\n' },
    }))
    await w.scanAll()
    await processQueue(w.ctx, w.env)
    expect(getChange(w.db, w.findingId()).failure).toBeNull()
    expect(getChange(w.db, checksId(w.app.id)).what).toBe(
        'Get its own checks to pass again',
    )
})

sandboxed(
    'checks whose program is not here are not called the app’s failure',
    async () => {
        const w = (world = await makeWorld({
            detectors: [],
            files: { 'test.sh': 'nope-runner test\n' },
        }))
        w.env.sandbox = undefined
        w.env.allowUnsandboxed = undefined
        await lookAtChecks(w.env)
        const id = checksId(w.app.id)
        expect(getFinding(w.db, id)?.state).toBe('needs_you')
        expect(getChange(w.db, id)).toMatchObject({
            what: 'Get its own checks to run here',
            failure: expect.stringContaining('nope-runner'),
        })
    },
    60_000,
)

const SERVER = `const page = await Bun.file('page.html').text()
Bun.serve({ port: Number(process.env.PORT ?? 3000), fetch: () => new Response(page, { headers: { 'content-type': 'text/html' } }) })
`
const BARE_APP = {
    config: '',
    files: {
        'package.json': '{"name":"shop","scripts":{"start":"bun server.js"}}',
        'server.js': SERVER,
        'page.html': '<h1>Shop</h1>\n',
        'tests/a.test.js': '',
        'bunfig.toml': '',
    },
}

sandboxed(
    'an app with no checks is proven by starting it, with the agent working from an empty folder',
    async () => {
        const { w, id, engine, state } = await ask(
            'Say hello',
            [
                async ({ cwd }, hand) => {
                    expect(existsSync(join(cwd, 'server.js'))).toBe(false)
                    expect(
                        await hand('plan', { sentence: 'Edit src/api/x.ts' }),
                    ).toContain('not technical')
                    await hand('plan', { sentence: 'Greet your visitors.' })
                    await hand('write', {
                        path: 'server.js',
                        content: 'throw new Error("TEST boom")\n',
                    })
                    return {}
                },
                async (_, hand) => {
                    await hand('write', { path: 'server.js', content: SERVER })
                    await hand('write', {
                        path: 'page.html',
                        content: '<h1>Hello</h1>\n',
                    })
                    return {}
                },
            ],
            BARE_APP,
        )
        w.env.sandbox = undefined
        w.env.allowUnsandboxed = undefined
        w.env.browser = null
        const result = await attemptFix(w.env, id)
        expect(listAttempts(w.db, id).at(-1)?.error).not.toContain('error')
        expect(result.status).toBe('proposed')
        expect(engine.runs[0]?.access).toBe('shell')
        expect(engine.runs[1]?.prompt).toContain('TEST boom')
        expect(getChange(w.db, id).what).toBe('Greet your visitors')
        expect(
            proofNames(w.db, id).find((p) => p.name === 'gate:start'),
        ).toMatchObject({
            ok: true,
            detail: 'the app installs, builds and starts, and its first page answers',
        })
        expect(state()).toBe('ready')
    },
    90_000,
)

test('a question the owner cannot read is asked again in plain words', async () => {
    const technical = {
        status: 'needs_human' as const,
        question: 'Should I edit src/theme.ts or the lockfile?',
        answers: ['theme.ts', 'lockfile'],
    }
    const { w, id, engine } = await ask('Change the colour', [
        () => technical,
        () => ({
            status: 'needs_human',
            question: 'Which colour do you want?',
            answers: ['Green', 'Blue'],
        }),
    ])
    expect((await attemptFix(w.env, id)).status).toBe('needs_you')
    expect(engine.runs[1]?.prompt).toContain('not technical. Ask it again')
    expect(openQuestion(w.db, id)).toMatchObject({
        text: 'Which colour do you want?',
        options: ['Green', 'Blue'],
    })

    const stubborn = await ask('Change the colour', [
        () => technical,
        () => technical,
    ])
    await attemptFix(stubborn.w.env, stubborn.id)
    const shown = openQuestion(stubborn.w.db, stubborn.id)
    expect(shown?.text).toContain('needs a choice from you')
    expect(shown?.options).toHaveLength(2)
    w.cleanup()
})

test("the owner's rules are in the trusted part of every prompt", () => {
    const rules = ['Never touch the prices']
    const job = { paths: ['**'] } as unknown as Parameters<typeof jobPrompt>[0]
    for (const prompt of [
        reviewPrompt('ideas', 'NOTES', rules),
        jobPrompt(job, 'Anything odd?', 'NOTES', rules),
    ]) {
        expect(prompt).toContain('- Never touch the prices')
        expect(prompt.indexOf('Never touch')).toBeLessThan(
            prompt.indexOf('<dossier>'),
        )
    }
    expect(reviewPrompt('ideas', 'NOTES')).not.toContain("owner's rules")
})
