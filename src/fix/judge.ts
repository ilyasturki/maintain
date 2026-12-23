import { rulesPrompt } from '../agent/prompt.ts'
import { runRecorded } from '../agent/record.ts'
import type { JsonSchema } from '../agent/schema.ts'
import { engineReady } from '../agent/select.ts'
import { aiStop, parkAi } from '../core/allowance.ts'
import type { Db } from '../core/db.ts'
import type { Finding } from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { type App, listApps } from '../core/registry.ts'
import { whysOf, withWhys } from '../core/whys.ts'
import { isDependencyFile } from '../detectors/ci/bot-pr-versions.ts'
import { AGENT_MODEL } from './agent-step.ts'
import { ENDINGS, brokenEnding } from './endings.ts'
import type { FixEnv } from './env.ts'
import type { Diff } from './gates.ts'
import { gitOut } from './git.ts'
import { deskOf } from './hands.ts'
import { isLockfile } from './paths.ts'
import {
    brokenRule,
    gateRules,
    isPlainRule,
    movedPackages,
    namedBy,
} from './rules.ts'
import type { Stuck } from './stuck.ts'

export type Item = { name: string; said: string }
export type Held = { name: string; rule: string }

export const KEPT = 'kept-by-rule'

export const keptWords = (names: readonly string[], rule: string): string =>
    `${names.join(', ')} kept as it is by the owner's rule "${rule}"`

// What each rule kept out of a change, read back from its proofs.
export const keptOf = (
    proofs: readonly { name: string; detail: string }[],
): { names: string; rule: string }[] =>
    proofs.flatMap(({ name, detail }) => {
        const [, names, rule] =
            /^([\s\S]*?) kept as it is by the owner's rule "([\s\S]*)"$/.exec(
                detail,
            ) ?? []
        return name === KEPT && names && rule ? [{ names, rule }] : []
    })

export class Unjudged extends Error {
    constructor(
        message: string,
        // Whether it is only waited for, or the reading itself went wrong.
        readonly away = false,
        readonly until: string | null = null,
    ) {
        super(message)
    }
}

type Part = {
    name?: string
    current?: string
    installed?: string
    from?: string | null
    target?: string
    fixedIn?: string | null
    to?: string | null
    coveredBy?: string | null
}

const UPDATES = new Set(['outdated', 'vuln'])

export function itemsOf(
    finding: Pick<Finding, 'kind' | 'evidence' | 'fix' | 'title'>,
): Item[] {
    const evidence = finding.evidence as {
        packages?: Part[]
        updates?: Part[]
    } | null
    const parts =
        UPDATES.has(finding.kind) ? evidence?.packages : evidence?.updates
    const items = new Map<string, Item>()
    for (const part of Array.isArray(parts) ? parts : []) {
        if (!part.name || part.coveredBy || part.fixedIn === null) continue
        const from = part.current ?? part.installed ?? part.from
        const to = part.target ?? part.fixedIn ?? part.to
        items.set(part.name, {
            name: part.name,
            said: `update the package ${part.name}${from ? ` from ${from}` : ''}${to ? ` to ${to}` : ''}`,
        })
    }
    if (items.size === 0 && finding.fix === 'merge-pr')
        return [{ name: finding.title, said: `apply: ${finding.title}` }]
    return [...items.values()]
}

type Verdicts = Record<string, Record<string, boolean>>

const verdictsKey = (appId: string): string => `rule_verdicts:${appId}`
const readKey = (changeId: string): string => `rules_read:${changeId}`

const verdictsOf = (db: Db, appId: string): Verdicts =>
    JSON.parse(getMeta(db, verdictsKey(appId)) ?? '{}') as Verdicts

const REMEMBERED = 400

function keepVerdicts(
    db: Db,
    app: App,
    changeId: string,
    rules: readonly string[],
    items: readonly Item[],
    held: readonly Held[],
): void {
    const known = verdictsOf(db, app.id)
    const kept: Verdicts = {}
    for (const rule of rulesNow(db, app, changeId)) {
        const before = Object.entries(known[rule] ?? {})
        const now =
            rules.includes(rule) ?
                items.map(({ name, said }): [string, boolean] => [
                    said,
                    held.some((h) => h.rule === rule && h.name === name),
                ])
            :   []
        kept[rule] = Object.fromEntries([...before, ...now].slice(-REMEMBERED))
    }
    setMeta(db, verdictsKey(app.id), JSON.stringify(kept))
}

export const rulesNow = (
    db: Db,
    app: Pick<App, 'id'>,
    changeId: string,
): string[] => [
    ...new Set([
        ...(listApps(db).find(({ id }) => id === app.id)?.rules ?? []),
        ...whysOf(db, changeId),
    ]),
]

// The user's rules for the app, without what they said of one change.
export const standingRules = (
    db: Db,
    app: Pick<App, 'id' | 'rules'>,
): string[] => (listApps(db).find(({ id }) => id === app.id) ?? app).rules ?? []

// A reason the AI alone could read never keeps the whole change from being shown again.
function spare(
    db: Db,
    app: App,
    finding: Pick<Finding, 'fix'>,
    names: readonly string[],
    held: Held[],
): Held[] {
    const whole =
        finding.fix === 'merge-pr'
        || names.every((name) => held.some((h) => h.name === name))
    if (!whole) return held
    const standing = standingRules(db, app)
    return held.filter(
        ({ name, rule }) =>
            standing.includes(rule) || namedBy(rule, [name]).length > 0,
    )
}

type Sorted = { held: Held[]; rules: string[]; items: Item[] }

// What is known without asking the AI, and what only it can tell.
function sort(
    db: Db,
    appId: string,
    rules: readonly string[],
    items: readonly Item[],
    names: readonly string[] = items.map(({ name }) => name),
): Sorted {
    const verdicts = verdictsOf(db, appId)
    const held: Held[] = []
    const open: { rule: string; item: Item }[] = []
    for (const rule of rules) {
        const named = namedBy(rule, names)
        const plain = isPlainRule(rule, names)
        for (const item of items) {
            const known = verdicts[rule]?.[item.said]
            if (named.includes(item.name) || known)
                held.push({ name: item.name, rule })
            else if (!plain && known === undefined) open.push({ rule, item })
        }
    }
    const left = open.filter(
        ({ item }) => !held.some(({ name }) => name === item.name),
    )
    return {
        held,
        rules: [...new Set(left.map(({ rule }) => rule))],
        items: [...new Set(left.map(({ item }) => item))],
    }
}

export const isUpdate = (finding: Pick<Finding, 'kind' | 'fix'>): boolean =>
    finding.fix === 'merge-pr'
    || (finding.fix === 'deterministic' && UPDATES.has(finding.kind))

const closes = (finding: Finding): boolean =>
    (finding.evidence as { action?: string } | null)?.action === 'close'

// Whether the AI has to read the rules before this change, which it does not make itself, can go on.
export function needsJudge(db: Db, app: App, finding: Finding): boolean {
    const rules = standingRules(db, app)
    if (rules.length === 0 || closes(finding)) return false
    if (finding.fix !== 'deterministic' && finding.fix !== 'merge-pr')
        return false
    const items = isUpdate(finding) ? itemsOf(finding) : []
    return items.length > 0 ?
            sort(db, app.id, rules, items).items.length > 0
        :   rules.some((rule) => !isPlainRule(rule))
}

export function heldOf(db: Db, app: App, finding: Finding): Held[] {
    if (!isUpdate(finding) || closes(finding)) return []
    const items = itemsOf(finding)
    const rules = withWhys(db, app, finding.id).rules ?? []
    const names = items.map(({ name }) => name)
    return spare(db, app, finding, names, sort(db, app.id, rules, items).held)
}

// Every part of it is what a rule keeps: it is neither done nor offered.
export function isKept(db: Db, app: App, finding: Finding): boolean {
    const held = heldOf(db, app, finding)
    if (held.length === 0) return false
    return (
        finding.fix === 'merge-pr'
        || itemsOf(finding).every(({ name }) =>
            held.some((h) => h.name === name),
        )
    )
}

const BROKEN: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['broken'],
    properties: {
        broken: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['thing', 'rule'],
                properties: {
                    thing: { type: 'number' },
                    rule: { type: 'number' },
                },
            },
        },
    },
}

const JUDGE_USD = 0.15
const JUDGE_MS = 3 * 60_000

async function ask(
    env: FixEnv,
    finding: Pick<Finding, 'id' | 'appId'>,
    rules: readonly string[],
    items: readonly Item[],
): Promise<{ held: Held[]; costUsd: number }> {
    const { db, ctx } = env
    const stop = aiStop(db, ctx.now())
    if (stop) throw new Unjudged('the AI is at its limit', true, stop.until)
    if (!(await engineReady(env)))
        throw new Unjudged('the AI is not signed in', true)
    const result = await runRecorded<{
        broken: { thing: number; rule: number }[]
    }>(
        env,
        { appId: finding.appId, changeId: finding.id, purpose: 'rules' },
        {
            cwd: deskOf(env.home, finding.id),
            prompt: rulesPrompt(
                rules,
                items.map(({ said }) => said),
            ),
            schema: BROKEN,
            budgetUsd: JUDGE_USD,
            timeoutMs: env.agentTimeoutMs ?? JUDGE_MS,
            access: 'read',
            model: AGENT_MODEL,
        },
    )
    if (result.limited)
        throw new Unjudged(
            'the AI is at its limit',
            true,
            parkAi(db, result.limitResetAt, ctx.now()),
        )
    const broken = result.structured?.broken
    if (
        !result.ok
        && (env.signal?.aborted
            || result.done.failure === 'signed-out'
            || !(await engineReady(env, true)))
    )
        throw new Unjudged('the AI is not signed in', true)
    if (!result.ok || !Array.isArray(broken))
        throw new Unjudged(result.error ?? 'the rules could not be judged')
    const held = broken.map(({ thing, rule }): Held => {
        const [item, said] = [items[thing - 1], rules[rule - 1]]
        // An answer about nothing that was asked is no answer.
        if (!item || !said) throw new Unjudged('the rules could not be judged')
        return { name: item.name, rule: said }
    })
    return { held, costUsd: result.costUsd }
}

export async function judgeUpdates(
    env: FixEnv,
    app: App,
    finding: Finding,
    items: readonly Item[] = itemsOf(finding),
    only: readonly string[] = rulesNow(env.db, app, finding.id),
): Promise<{ held: Held[]; costUsd: number }> {
    const names = itemsOf(finding).map(({ name }) => name)
    const known = sort(env.db, app.id, only, items, names)
    const settled = (held: Held[], costUsd = 0) => ({
        held: spare(env.db, app, finding, names, held),
        costUsd,
    })
    if (known.items.length === 0) return settled(known.held)
    const standing = standingRules(env.db, app)
    const optional = !known.rules.some((rule) => standing.includes(rule))
    let said: { held: Held[]; costUsd: number }
    try {
        said = await ask(env, finding, known.rules, known.items)
    } catch (error) {
        if (optional && error instanceof Unjudged) return settled(known.held)
        throw error
    }
    keepVerdicts(env.db, app, finding.id, known.rules, known.items, said.held)
    return settled([...known.held, ...said.held], said.costUsd)
}

type Read = { rules: string[]; ours: boolean }

const readOf = (db: Db, changeId: string): Read =>
    JSON.parse(
        getMeta(db, readKey(changeId)) ?? '{"rules":[],"ours":true}',
    ) as Read

export const readRules = (
    db: Db,
    changeId: string,
    rules: readonly string[],
    ours = readOf(db, changeId).ours,
): void => setMeta(db, readKey(changeId), JSON.stringify({ rules, ours }))

const PATCH = 24_000

// What a finished change breaks of the rules it was not made under, whoever made it.
export async function judgeChange(
    env: FixEnv,
    app: App,
    finding: Finding,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<{ held: Held | null; costUsd: number }> {
    const { db } = env
    const { rules: read, ours } = readOf(db, finding.id)
    const now = standingRules(db, app)
    const rules = now.filter((rule) => !read.includes(rule))
    if (rules.length === 0) return { held: null, costUsd: 0 }
    const plain = await gateRules(env, dir, base, diff, rules)
    const broken = plain && !plain.ok && brokenRule(plain)
    if (broken) return { held: { name: '', rule: broken }, costUsd: 0 }
    const moved = (await movedPackages(env, dir, base, diff)).map(
        ({ name }) => name,
    )
    const items =
        ours && isUpdate(finding) ?
            itemsOf(finding).filter(({ name }) => moved.includes(name))
        :   []
    let judged: { held: Held[]; costUsd: number } = { held: [], costUsd: 0 }
    const open = rules.filter(
        (rule) =>
            !isPlainRule(rule, [
                ...moved,
                ...itemsOf(finding).map(({ name }) => name),
            ]),
    )
    if (
        items.length > 0
        && diff.changes.every(({ path }) => isDependencyFile(path))
    )
        judged = await judgeUpdates(env, app, finding, items, rules)
    else if (open.length > 0) {
        const patch = await gitOut(env, dir, [
            'diff',
            '--no-renames',
            base,
            diff.tree,
            '--',
            '.',
            ...diff.changes
                .filter(({ path }) => isLockfile(path))
                .map(({ path }) => `:(exclude,literal)${path}`),
        ])
        const said = [
            `change these files: ${diff.changes.map(({ path }) => path).join(', ')}`,
            ...(moved.length > 0 ?
                [`move these packages: ${moved.join(', ')}`]
            :   []),
            patch.slice(0, PATCH),
            ...(patch.length > PATCH ?
                ['The rest is not shown: count a rule it may break as broken.']
            :   []),
        ].join('\n')
        judged = await ask(env, finding, open, [{ name: '', said }])
    }
    const held = judged.held[0] ?? null
    if (!held) readRules(db, finding.id, now)
    return { held, costUsd: judged.costUsd }
}

// Why a prepared change may not go online yet: a rule given since forbids it, or cannot be read now.
export async function stoppedByRules(
    judging: () => Promise<{ held: Held | null }>,
    // Whether what the rule keeps can be taken out and the rest made again.
    parts = false,
): Promise<Stuck | null> {
    try {
        const { held } = await judging()
        if (!held) return null
        const reason = `the owner's rule "${held.rule}" is broken`
        return parts ?
                { kind: 'redo', cause: 'rule', reason }
            :   { kind: 'stop', ending: brokenEnding(held.rule), reason }
    } catch (error) {
        if (!(error instanceof Unjudged)) throw error
        return {
            kind: 'wait',
            ending: ENDINGS.rulesUnread,
            reason: `the owner's rules could not be read: ${error.message}`,
        }
    }
}
