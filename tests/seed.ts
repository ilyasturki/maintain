import { insertAttempt, type NewAttempt } from '../src/core/attempts.ts'
import { homeDir, openHome, type Db } from '../src/core/db.ts'
import { recordEvent } from '../src/core/events.ts'
import { fingerprint } from '../src/core/finding.ts'
import type { Recipe } from '../src/core/recipe.ts'
import type {
    FindingState,
    Fix,
    Intent,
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
    fix?: Fix
    state?: FindingState
    intent?: Intent | null
    recipe?: Recipe | null
    branch?: string | null
    prUrl?: string | null
    mergedSha?: string | null
    attempts?: SeedAttempt[]
}

export type SeedApp = {
    id: string
    path?: string
    remote?: string | null
    stacks?: Stack[]
    tier?: Tier
    paused?: boolean
}

export type SeedSpec = {
    apps?: SeedApp[]
    findings?: SeedFinding[]
    paused?: boolean
}

const AT = '2026-01-01T00:00:00.000Z'

export function seedDb(db: Db, spec: SeedSpec): string[] {
    const ids: string[] = []
    db.transaction(() => {
        for (const app of spec.apps ?? [])
            db.query(
                `INSERT INTO apps (id, name, path, remote, default_branch, stacks, tier, policy, paused, added_at)
                 VALUES ($id, $id, $path, $remote, 'main', $stacks, $tier, '{}', $paused, $at)`,
            ).run({
                id: app.id,
                path: app.path ?? `/seed/${app.id}`,
                remote: app.remote ?? null,
                stacks: JSON.stringify(app.stacks ?? []),
                tier: app.tier ?? 'side',
                paused: app.paused ? 1 : 0,
                at: AT,
            })
        for (const finding of spec.findings ?? []) {
            const detector = finding.detector ?? 'seed/finding'
            const kind = finding.kind ?? 'seed'
            const subject = finding.subject ?? `subject-${ids.length + 1}`
            const id = fingerprint(finding.app, detector, kind, subject)
            const state = finding.state ?? 'open'
            db.query(
                `INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, recipe, state, intent, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha)
                 VALUES ($id, $app, $watcher, $detector, $kind, $subject, $severity, $title, $detail, 'null', $fix, $recipe, $state, $intent, $at, $at, $resolvedAt, $attempts, $branch, $prUrl, $mergedSha)`,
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
                fix: finding.fix ?? 'none',
                recipe: finding.recipe ? JSON.stringify(finding.recipe) : null,
                state,
                intent: finding.intent ?? null,
                at: AT,
                resolvedAt: state === 'resolved' ? AT : null,
                attempts: finding.attempts?.length ?? 0,
                branch: finding.branch ?? null,
                prUrl: finding.prUrl ?? null,
                mergedSha: finding.mergedSha ?? null,
            })
            recordEvent(db, {
                ts: AT,
                appId: finding.app,
                findingId: id,
                actor: 'watcher',
                action: 'detected',
            })
            for (const attempt of finding.attempts ?? [])
                insertAttempt(db, {
                    ...attempt,
                    findingId: id,
                    startedAt: attempt.startedAt ?? AT,
                })
            ids.push(id)
        }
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
