import { endAgentRun, startAgentRun } from '../src/agent/record.ts'
import { type Allowance, recordAllowance } from '../src/core/allowance.ts'
import { insertAttempt, type NewAttempt } from '../src/core/attempts.ts'
import {
    type ChangeRow,
    askQuestion,
    patchChange,
    recordState,
} from '../src/core/changes.ts'
import { homeDir, openHome, type Db } from '../src/core/db.ts'
import { recordEvent } from '../src/core/events.ts'
import { fingerprint, getFinding } from '../src/core/finding.ts'
import { recordRunEvent } from '../src/core/live.ts'
import { setMeta } from '../src/core/meta.ts'
import type { Recipe } from '../src/core/recipe.ts'
import type {
    Actor,
    FindingState,
    Fix,
    Focus,
    Freedom,
    Intent,
    Json,
    Mode,
    Severity,
    Stack,
    Tier,
    Watcher,
} from '../src/core/types.ts'

export type SeedAttempt = Omit<NewAttempt, 'findingId' | 'startedAt'> & {
    startedAt?: string
}

export type SeedFinding = {
    app: string
    watcher?: Watcher
    detector?: string
    kind?: string
    subject?: string
    severity?: Severity
    title?: string
    detail?: string
    evidence?: Json
    fix?: Fix
    state?: FindingState
    intent?: Intent | null
    recipe?: Recipe | null
    branch?: string | null
    prUrl?: string | null
    mergedSha?: string | null
    mergedAlone?: boolean
    mergedAt?: string | null
    dismissReason?: string | null
    firstSeen?: string
    events?: {
        ts: string
        actor?: Actor
        action: string
        detail?: Json
    }[]
    attempts?: SeedAttempt[]
    hold?: boolean
    change?: Partial<Omit<ChangeRow, 'id'>>
    question?: { text: string; options: string[]; askedAt?: string }
    says?: { ts: string; sentence: string; detail?: Record<string, unknown> }[]
    agent?: { purpose: string; at: string; endedAt: string; weekShare?: number }
}

export type SeedApp = {
    id: string
    name?: string
    tierReasons?: string[]
    path?: string
    remote?: string | null
    stacks?: Stack[]
    tier?: Tier
    mode?: Mode
    paused?: boolean
    focus?: Focus
    freedom?: Freedom
    rules?: string[]
    url?: string
    picture?: string
    pausedAt?: string
    startedAt?: string
}

export type SeedRun = {
    app: string
    watcher: Watcher
    detector?: string
    finishedAt: string
    ok?: boolean
    error?: string | null
}

export type SeedMove = {
    id: string
    state?: FindingState
    intent?: Intent | null
    mergedSha?: string
    mergedAt?: string
    change?: Partial<Omit<ChangeRow, 'id'>>
    question?: { text: string; options: string[] }
    attempts?: SeedAttempt[]
    say?: string
}

export type SeedSpec = {
    moves?: SeedMove[]
    runs?: SeedRun[]
    apps?: SeedApp[]
    findings?: SeedFinding[]
    paused?: boolean
    allowance?: Omit<Allowance, 'engine' | 'readAt'>[]
    meta?: Record<string, string>
}

const AT = '2026-01-01T00:00:00.000Z'

export function seedDb(db: Db, spec: SeedSpec): string[] {
    const ids: string[] = []
    db.transaction(() => {
        for (const app of spec.apps ?? [])
            db.query(
                `INSERT INTO apps (id, name, path, remote, default_branch, stacks, tier, policy, paused, added_at)
                 VALUES ($id, $name, $path, $remote, 'main', $stacks, $tier, $policy, $paused, $at)`,
            ).run({
                id: app.id,
                name: app.name ?? app.id,
                path: app.path ?? `/seed/${app.id}`,
                remote: app.remote ?? null,
                stacks: JSON.stringify(app.stacks ?? []),
                tier: app.tier ?? 'side',
                policy: JSON.stringify(app.mode ? { mode: app.mode } : {}),
                paused: app.paused ? 1 : 0,
                at: AT,
            })
        for (const app of spec.apps ?? [])
            for (const [column, value] of [
                ['focus', app.focus],
                ['freedom', app.freedom],
                ['rules', app.rules && JSON.stringify(app.rules)],
                ['url', app.url],
                ['picture', app.picture],
                ['paused_at', app.pausedAt],
                ['started_at', app.startedAt],
            ] as const)
                if (value !== undefined)
                    db.query(`UPDATE apps SET ${column} = ? WHERE id = ?`).run(
                        value,
                        app.id,
                    )
        for (const app of spec.apps ?? [])
            if (app.tierReasons)
                recordEvent(db, {
                    ts: AT,
                    appId: app.id,
                    findingId: null,
                    actor: 'user',
                    action: 'app_added',
                    detail: {
                        tierGuess: {
                            tier: app.tier ?? 'side',
                            reasons: app.tierReasons,
                        },
                    },
                })
        for (const finding of spec.findings ?? []) {
            const detector = finding.detector ?? 'seed/finding'
            const kind = finding.kind ?? 'seed'
            const subject = finding.subject ?? `subject-${ids.length + 1}`
            const id = fingerprint(finding.app, detector, kind, subject)
            const state = finding.state ?? 'open'
            db.query(
                `INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, recipe, state, intent, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, dismiss_reason, merged_alone, merged_at)
                 VALUES ($id, $app, $watcher, $detector, $kind, $subject, $severity, $title, $detail, $evidence, $fix, $recipe, $state, $intent, $first, $at, $resolvedAt, $attempts, $branch, $prUrl, $mergedSha, $dismissReason, $mergedAlone, $mergedAt)`,
            ).run({
                id,
                app: finding.app,
                watcher: finding.watcher ?? 'hygiene',
                detector,
                kind,
                subject,
                severity: finding.severity ?? 'medium',
                title: finding.title ?? `Seeded ${state} finding`,
                detail: finding.detail ?? '',
                evidence: JSON.stringify(finding.evidence ?? null),
                fix: finding.fix ?? 'none',
                recipe: finding.recipe ? JSON.stringify(finding.recipe) : null,
                state,
                intent: finding.intent ?? null,
                at: AT,
                first: finding.firstSeen ?? AT,
                dismissReason: finding.dismissReason ?? null,
                resolvedAt: state === 'resolved' ? AT : null,
                attempts: finding.attempts?.length ?? 0,
                branch: finding.branch ?? null,
                prUrl: finding.prUrl ?? null,
                mergedSha: finding.mergedSha ?? null,
                mergedAlone: finding.mergedAlone ? 1 : 0,
                mergedAt: finding.mergedAt ?? null,
            })
            if (finding.hold)
                db.query('UPDATE findings SET hold = 1 WHERE id = ?').run(id)
            if (finding.change) patchChange(db, id, finding.change)
            if (finding.question)
                askQuestion(
                    db,
                    id,
                    finding.question.text,
                    finding.question.options,
                    new Date(finding.question.askedAt ?? AT),
                )
            let runId: number | null = null
            if (finding.agent) {
                const run = startAgentRun(db, {
                    appId: finding.app,
                    changeId: id,
                    purpose: finding.agent.purpose,
                    engine: 'claude',
                    model: 'opus',
                    at: finding.agent.at,
                })
                endAgentRun(db, run, {
                    at: finding.agent.endedAt,
                    status: 'done',
                })
                db.query(
                    'UPDATE agent_runs SET week_share = ? WHERE id = ?',
                ).run(finding.agent.weekShare ?? null, run)
                runId = run
            }
            for (const { ts, sentence, detail } of finding.says ?? [])
                recordRunEvent(db, {
                    ts,
                    appId: finding.app,
                    changeId: id,
                    runId,
                    kind: 'say',
                    sentence,
                    detail: (detail as Json | undefined) ?? null,
                })
            recordEvent(db, {
                ts: AT,
                appId: finding.app,
                findingId: id,
                actor: 'watcher',
                action: 'detected',
            })
            for (const event of finding.events ?? [])
                recordEvent(db, {
                    ts: event.ts,
                    appId: finding.app,
                    findingId: id,
                    actor: event.actor ?? 'runner',
                    action: event.action,
                    detail: event.detail ?? null,
                })
            for (const attempt of finding.attempts ?? [])
                insertAttempt(db, {
                    ...attempt,
                    findingId: id,
                    startedAt: attempt.startedAt ?? AT,
                })
            ids.push(id)
        }
        for (const move of spec.moves ?? []) {
            for (const [column, value] of [
                ['state', move.state],
                ['intent', move.intent],
                ['merged_sha', move.mergedSha],
                ['merged_at', move.mergedAt],
            ] as const)
                if (value !== undefined)
                    db.query(
                        `UPDATE findings SET ${column} = ? WHERE id = ?`,
                    ).run(value, move.id)
            if (move.change) patchChange(db, move.id, move.change)
            for (const attempt of move.attempts ?? [])
                insertAttempt(db, {
                    ...attempt,
                    findingId: move.id,
                    startedAt: attempt.startedAt ?? AT,
                })
            if (move.question)
                askQuestion(
                    db,
                    move.id,
                    move.question.text,
                    move.question.options,
                    new Date(),
                )
            if (move.say)
                recordRunEvent(db, {
                    ts: new Date().toISOString(),
                    appId: getFinding(db, move.id)?.appId,
                    changeId: move.id,
                    kind: 'say',
                    sentence: move.say,
                })
            else recordState(db, move.id, new Date())
        }
        for (const run of spec.runs ?? [])
            db.query(
                `INSERT INTO runs (app_id, watcher, detector, started_at, finished_at, ok, error, found)
                 VALUES ($app, $watcher, $detector, $at, $at, $ok, $error, 0)`,
            ).run({
                app: run.app,
                watcher: run.watcher,
                detector: run.detector ?? `${run.watcher}/seed`,
                at: run.finishedAt,
                ok: run.ok === false ? 0 : 1,
                error: run.error ?? null,
            })
        for (const row of spec.allowance ?? [])
            recordAllowance(db, {
                ...row,
                engine: 'claude',
                readAt: new Date().toISOString(),
            })
        for (const [key, value] of Object.entries(spec.meta ?? {}))
            setMeta(db, key, value)
        if (spec.paused)
            db.query(
                "INSERT INTO meta (key, value) VALUES ('paused', '1')",
            ).run()
    })()
    return ids
}

if (import.meta.main) {
    const spec = JSON.parse(await Bun.stdin.text()) as SeedSpec
    const db = openHome(homeDir(process.env))
    console.log(JSON.stringify(seedDb(db, spec)))
    db.close()
}
