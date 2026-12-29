import { createHash } from 'node:crypto'
import { rulesPrompt } from '../agent/prompt.ts'
import { runRecorded } from '../agent/record.ts'
import { type JsonSchema, TOUCHES, type Touches } from '../agent/schema.ts'
import { engineReady } from '../agent/select.ts'
import { aiStop, parkAi } from '../core/allowance.ts'
import { isPlain } from '../api/sentences.ts'
import type { Proof } from '../core/attempts.ts'
import type { Db } from '../core/db.ts'
import { recordEvent } from '../core/events.ts'
import type { Finding } from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { type App, listApps } from '../core/registry.ts'
import { whysOf, withWhys } from '../core/whys.ts'
import type { Assessment } from '../detectors/ci/bot-pr-gates.ts'
import type { PackageChange } from '../detectors/ci/bot-pr-versions.ts'
import { AGENT_MODEL } from './agent-step.ts'
import { asksBy } from './always-asks.ts'
import { ENDINGS, brokenEnding, heldFor } from './endings.ts'
import type { FixEnv } from './env.ts'
import type { Diff } from './gates.ts'
import { gitOut } from './git.ts'
import { deskOf } from './hands.ts'
import { isLockfile } from './paths.ts'
import {
    type Broken,
    RULE_GATE,
    gateRules,
    movedBy,
    movedPackages,
    namedBy,
} from './rules.ts'
import type { Stuck } from './stuck.ts'

export type Item = { name: string; said: string; to?: string }
export type Held = { name: string; rule: string; to?: string }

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

export const namesOut = (proofs: readonly Proof[]): Set<string> =>
    new Set(keptOf(proofs).flatMap(({ names }) => names.split(', ')))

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
            ...(to ? { to } : {}),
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

// What a rule was read to forbid is left out of the next try. False when nothing more would be than in `proofs`, the
// record of the change that was read.
export function leaveOut(
    db: Db,
    app: App,
    finding: Finding,
    broken: readonly Broken[],
    proofs: readonly Proof[],
): boolean {
    const items = itemsOf(finding)
    const out = namesOut(proofs)
    const known = verdictsOf(db, app.id)
    const kept = Object.fromEntries(
        rulesNow(db, app, finding.id).map((said) => [said, known[said] ?? {}]),
    )
    for (const { rule, parts } of broken) {
        // A part left out that moved all the same was moved by the others.
        const named = items.filter(
            ({ name }) => parts.includes(name) && !out.has(name),
        )
        const held = (named.length > 0 ? named : items).map(
            ({ said }): [string, boolean] => [said, true],
        )
        kept[rule] = Object.fromEntries(
            [...Object.entries(kept[rule] ?? {}), ...held].slice(-REMEMBERED),
        )
    }
    setMeta(db, verdictsKey(app.id), JSON.stringify(kept))
    return heldOf(db, app, finding).some(({ name }) => !out.has(name))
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
const standingRules = (db: Db, app: Pick<App, 'id' | 'rules'>): string[] =>
    (listApps(db).find(({ id }) => id === app.id) ?? app).rules ?? []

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

export const isUpdate = (finding: Pick<Finding, 'kind' | 'fix'>): boolean =>
    finding.fix === 'merge-pr'
    || (finding.fix === 'deterministic' && UPDATES.has(finding.kind))

const closes = (finding: Finding): boolean =>
    (finding.evidence as { action?: string } | null)?.action === 'close'

export const needsReading = (db: Db, app: App, finding: Finding): boolean =>
    standingRules(db, app).length > 0 && !closes(finding)

// What is known to be kept before anything is made: it is named, or was read to be.
export function heldOf(db: Db, app: App, finding: Finding): Held[] {
    if (!isUpdate(finding) || closes(finding)) return []
    const items = itemsOf(finding)
    const names = items.map(({ name }) => name)
    const verdicts = verdictsOf(db, app.id)
    const held = (withWhys(db, app, finding.id).rules ?? []).flatMap((rule) => {
        const named = namedBy(rule, names)
        return items
            .filter(
                ({ name, said }) =>
                    named.includes(name) || verdicts[rule]?.[said],
            )
            .map(({ name, to }): Held => ({
                name,
                rule,
                ...(to ? { to } : {}),
            }))
    })
    return spare(db, app, finding, names, held)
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
                required: ['rule', 'moved', 'how'],
                properties: {
                    rule: { type: 'number' },
                    moved: { type: 'number' },
                    how: { type: 'string' },
                },
            },
        },
        touches: TOUCHES,
    },
}

const JUDGE_USD = 0.15
const JUDGE_MS = 3 * 60_000

type Finished = {
    // Tells this content from any other.
    exact: string
    files: string[]
    moved: Pick<PackageChange, 'name' | 'from' | 'to'>[]
    patch: string
}

const MOST_HOW = 200

const howOf = (said: string): string => {
    const how = said.replace(/\s+/g, ' ').trim()
    return how.length <= MOST_HOW && isPlain(how) ? how : ''
}

async function ask(
    env: FixEnv,
    finding: Pick<Finding, 'id' | 'appId'>,
    rules: readonly string[],
    { files, moved }: Finished,
    patch: string,
): Promise<Pick<Reading, 'broken' | 'asks' | 'costUsd'>> {
    const { db, ctx } = env
    const stop = aiStop(db, ctx.now())
    if (stop) throw new Unjudged('the AI is at its limit', true, stop.until)
    if (!(await engineReady(env)))
        throw new Unjudged('the AI is not signed in', true)
    const result = await runRecorded<{
        broken: { rule: number; moved: number; how: string }[]
        touches?: Touches
    }>(
        env,
        { appId: finding.appId, changeId: finding.id, purpose: 'rules' },
        {
            cwd: deskOf(env.home, finding.id),
            prompt: rulesPrompt({
                rules,
                files,
                moved: moved.map(
                    ({ name, from, to }) =>
                        `${name}${from ? ` from ${from}` : ', new'}${to ? ` to ${to}` : ', taken out'}`,
                ),
                patch,
            }),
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
    const said = result.structured?.broken
    if (
        !result.ok
        && (env.signal?.aborted
            || result.done.failure === 'signed-out'
            || !(await engineReady(env, true)))
    )
        throw new Unjudged('the AI is not signed in', true)
    if (!result.ok || !Array.isArray(said))
        throw new Unjudged(result.error ?? 'the rules could not be judged')
    const broken = said.map(({ rule, moved: part, how }): Broken => {
        const [words, name] = [rules[rule - 1], moved[part - 1]?.name]
        // An answer about nothing that was asked is no answer.
        if (!words || (part !== 0 && !name))
            throw new Unjudged('the rules could not be judged')
        return { rule: words, how: howOf(how), parts: name ? [name] : [] }
    })
    return {
        broken,
        asks: asksBy(result.structured?.touches),
        costUsd: result.costUsd,
    }
}

type Reading = {
    broken: Broken[]
    // Why the change waits for a yes though no rule is broken, or null.
    asks: string | null
    costUsd: number
    proof: Proof | null
}

const READ_NONE: Reading = {
    broken: [],
    asks: null,
    costUsd: 0,
    proof: null,
}

const PIECE = 60_000

export const inPieces = (patch: string): string[] =>
    Array.from(
        { length: Math.max(1, Math.ceil(patch.length / PIECE)) },
        (_, index) => {
            const at = index * PIECE
            const piece = patch.slice(at, at + PIECE)
            if (at === 0 || piece.startsWith('diff --git ')) return piece
            const file = patch.lastIndexOf('\ndiff --git ', at - 1) + 1
            return `${/.*/.exec(patch.slice(file))![0]}\n${piece}`
        },
    )

// The rules against the change as it is about to be offered or sent, whoever made it. The same content is read once.
async function reading(
    env: FixEnv,
    app: App,
    finding: Finding,
    done: Finished,
): Promise<Reading> {
    const { db } = env
    const standing = standingRules(db, app)
    const rules = isUpdate(finding) ? rulesNow(db, app, finding.id) : standing
    if (rules.length === 0) return READ_NONE
    const exact = createHash('sha256')
        .update(JSON.stringify([rules, done.exact]))
        .digest('hex')
    const known = JSON.parse(getMeta(db, readKey(finding.id)) ?? 'null') as {
        exact?: string
        broken: Broken[]
        asks?: string | null
    } | null
    const kept = known?.exact === exact ? known : null
    let broken = kept?.broken
    // One kept by an earlier version was never asked what it touches.
    let asks =
        kept && kept.asks === undefined ?
            asksBy(undefined)
        :   (kept?.asks ?? null)
    let costUsd = 0
    if (!broken) {
        broken = []
        try {
            for (const piece of inPieces(done.patch)) {
                const said = await ask(env, finding, rules, done, piece)
                costUsd += said.costUsd
                broken.push(...said.broken)
                asks ??= said.asks
            }
        } catch (error) {
            // What was said of one change only guides it: it never waits for the AI.
            if (standing.length === 0 && error instanceof Unjudged)
                return READ_NONE
            throw error
        }
        setMeta(
            db,
            readKey(finding.id),
            JSON.stringify({ exact, broken, asks }),
        )
    }
    const held = new Set(heldOf(db, app, finding).map(({ name }) => name))
    const left = itemsOf(finding).filter(({ name }) => !held.has(name))
    const against = byRule(broken).filter(
        ({ rule, parts }) =>
            standing.includes(rule)
            || (parts.length > 0
                && left.some(({ name }) => !parts.includes(name))),
    )
    return {
        broken: against,
        asks,
        costUsd,
        proof:
            against.length > 0 || standing.length === 0 ?
                null
            :   {
                    name: RULE_GATE,
                    ok: true,
                    detail: `${standing.length} of the owner's rules read against the finished change`,
                    durationMs: 0,
                },
    }
}

const byRule = (broken: readonly Broken[]): Broken[] => {
    const rules = new Map<string, Broken>()
    for (const one of broken) {
        const known = rules.get(one.rule)
        rules.set(one.rule, {
            ...(known ?? one),
            parts: [...new Set([...(known?.parts ?? []), ...one.parts])],
        })
    }
    return [...rules.values()]
}

export async function readChange(
    env: FixEnv,
    app: App,
    finding: Finding,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<Reading> {
    const { db } = env
    const rules = rulesNow(db, app, finding.id)
    if (rules.length === 0) return READ_NONE
    const plain = await gateRules(env, dir, base, diff, rules)
    if (plain) return { ...READ_NONE, broken: [plain] }
    const moved = new Map(
        (await movedPackages(env, dir, base, diff)).map((one) => [
            one.name,
            one,
        ]),
    )
    const against = heldOf(db, app, finding).filter(({ name }) =>
        moved.has(name),
    )
    if (against.length > 0)
        return {
            ...READ_NONE,
            broken: against.map(({ rule, name }) => movedBy(rule, [name])),
        }
    const show = (...options: string[]): Promise<string> =>
        gitOut(env, dir, ['diff', '--no-renames', ...options])
    return await reading(env, app, finding, {
        exact: await show('--raw', '--no-abbrev', base, diff.tree),
        files: diff.changes.map(({ path }) => path),
        moved: [...moved.values()],
        patch: await show(
            '--irreversible-delete',
            base,
            diff.tree,
            '--',
            '.',
            ...diff.changes
                .filter(({ path }) => isLockfile(path))
                .map(({ path }) => `:(exclude,literal)${path}`),
        ),
    })
}

export async function readPull(
    env: FixEnv,
    app: App,
    finding: Finding,
    { pull, files, packages }: Assessment,
): Promise<Reading> {
    const names = packages.map(({ name }) => name)
    for (const rule of rulesNow(env.db, app, finding.id)) {
        const parts = namedBy(rule, names)
        if (parts.length > 0)
            return { ...READ_NONE, broken: [movedBy(rule, parts)] }
    }
    return await reading(env, app, finding, {
        exact: pull.sha,
        files: files.map(({ path }) => path),
        moved: packages,
        patch: files
            .filter(({ path }) => !isLockfile(path))
            .map(
                ({ path, patch }) =>
                    `diff --git a/${path} b/${path}\n${patch ?? '(not shown)'}`,
            )
            .join('\n'),
    })
}

const REFUSED = 'rule_refused'

export const keepRefusal = (
    { db, ctx }: Pick<FixEnv, 'db' | 'ctx'>,
    finding: Pick<Finding, 'id' | 'appId'>,
    rule: string,
): void =>
    void recordEvent(db, {
        ts: ctx.now().toISOString(),
        appId: finding.appId,
        findingId: finding.id,
        actor: 'runner',
        action: REFUSED,
        detail: { rule },
    })

// The rule an earlier try went against since the change was last online, while it still stands: a later reading
// that says otherwise is not enough to send it alone.
export function refusedBy(
    db: Db,
    app: Pick<App, 'id'>,
    changeId: string,
): string | null {
    const rows = db
        .query<{ rule: string }, [string, string, string]>(
            `SELECT json_extract(detail, '$.rule') AS rule FROM events
             WHERE finding_id = ? AND action = ? AND id > COALESCE((SELECT MAX(id) FROM events
                 WHERE finding_id = ? AND action IN ('merged', 'merged_alone')), 0)
             ORDER BY id DESC`,
        )
        .all(changeId, REFUSED, changeId)
    const standing = rulesNow(db, app, changeId)
    return rows.find(({ rule }) => standing.includes(rule))?.rule ?? null
}

// Why a prepared change may not go online yet: a rule forbids it, or cannot be read now.
export async function stoppedByRules(
    env: FixEnv,
    app: App,
    finding: Finding,
    proofs: readonly Proof[],
    read: () => Promise<Reading>,
    // Whether what the rule keeps can be taken out and the rest made again.
    parts = isUpdate(finding),
    alone = false,
): Promise<Stuck | null> {
    try {
        const { broken, asks } = await read()
        const [first] = broken
        if (!first)
            return alone && asks !== null ?
                    { kind: 'wait', ending: heldFor(asks), reason: asks }
                :   null
        const reason = `the owner's rule "${first.rule}" is broken`
        const mendedByAi = proofs.some(({ name }) => name === 'agent')
        if (
            !parts
            || mendedByAi
            || !leaveOut(env.db, app, finding, broken, proofs)
        ) {
            keepRefusal(env, finding, first.rule)
            return { kind: 'stop', ending: brokenEnding(first), reason }
        }
        return isKept(env.db, app, finding) ?
                { kind: 'kept', reason }
            :   { kind: 'redo', cause: 'rule', reason }
    } catch (error) {
        if (!(error instanceof Unjudged)) throw error
        return {
            kind: 'wait',
            ending: ENDINGS.rulesUnread,
            reason: `the owner's rules could not be read: ${error.message}`,
        }
    }
}
