import { evidenceRows } from '../../../src/core/evidence.ts'
import type {
    EventRecord,
    FindingSummary,
    Json,
    Proof,
    Severity,
} from '../../../src/api/types.ts'

const LOCALE = 'en-GB'

export function ago(iso: string | null, now = Date.now()): string {
    if (!iso) return 'never'
    const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
    if (seconds < 90) return 'just now'
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `${minutes} min ago`
    const hours = Math.round(minutes / 60)
    if (hours < 36) return `${hours} h ago`
    const days = Math.round(hours / 24)
    return `${days} ${days === 1 ? 'day' : 'days'} ago`
}

export function timeOf(iso: string | null): string {
    if (!iso) return 'never'
    return new Date(iso).toLocaleTimeString(LOCALE, {
        hour: '2-digit',
        minute: '2-digit',
    })
}

export function whenOf(iso: string | null, now = new Date()): string {
    if (!iso) return 'never'
    const date = new Date(iso)
    const sameDay = date.toDateString() === now.toDateString()
    return sameDay ?
            timeOf(iso)
        :   `${date.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' })} ${timeOf(iso)}`
}

export function dayOf(iso: string, now = new Date()): string {
    const date = new Date(iso)
    const days = Math.round(
        (new Date(now.toDateString()).getTime()
            - new Date(date.toDateString()).getTime())
            / 86_400_000,
    )
    if (days === 0) return 'Today'
    if (days === 1) return 'Yesterday'
    return date.toLocaleDateString(LOCALE, {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
    })
}

export function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`
}

export function usd(value: number): string {
    return `$${value.toFixed(2)}`
}

export function duration(ms: number): string {
    if (ms < 1000) return `${ms} ms`
    const seconds = ms / 1000
    if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`
    return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`
}

export function proofText(proof: Proof): string {
    return `${proof.name} ${proof.detail}`.trim()
}

export function proofChips(proofs: Proof[]): { text: string; ok: boolean }[] {
    const merged = new Map<
        string,
        { text: string; ok: boolean; details: string[] }
    >()
    for (const proof of proofs) {
        const base = proof.name.replace(/\s+(before|after)$/i, '').trim()
        const detail = proof.detail
            .replace(/^(pass|green|clean|ok)$/i, '')
            .trim()
        const entry = merged.get(base) ?? { text: base, ok: true, details: [] }
        entry.ok &&= proof.ok && proof.level !== 'amber'
        const shown =
            proof.level === 'not-run' ? 'not run'
            : proof.level === 'amber' ? 'flagged'
            : detail
        if (shown && !entry.details.includes(shown)) entry.details.push(shown)
        merged.set(base, entry)
    }
    return [...merged.values()].map((entry) => ({
        text: [entry.text, ...entry.details].join(' '),
        ok: entry.ok,
    }))
}

export const WATCHER_NAMES: Record<string, string> = {
    security: 'Security watcher',
    deps: 'Dependency watcher',
    ci: 'CI watcher',
    hygiene: 'Hygiene watcher',
    prod: 'Production watcher',
    release: 'Release watcher',
    review: 'Monthly review',
}

export const STATE_NAMES: Record<string, string> = {
    open: 'Open',
    queued: 'Queued for a fix',
    fixing: 'Being fixed',
    proposed: 'Waiting for approval',
    merged: 'Merged',
    needs_you: 'Needs you',
    gave_up: 'The tool gave up',
    reverted: 'Reverted',
    dismissed: 'Dismissed',
    resolved: 'Resolved',
}

export const IDEA_PENDING: Record<string, string> = {
    approve: 'Approved, building on the next pass',
    reject: 'Rejected, settling on the next pass',
}

export const INTENT_PENDING: Record<string, string> = {
    approve: 'Approved, merging on the next pass',
    reject: 'Rejected, closing on the next pass',
    undo: 'Undo requested, reverting on the next pass',
    fix: 'Fix requested, starting on the next pass',
}

export const SEVERITY_RANK: Record<Severity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
    info: 4,
}

type Detail = Record<string, Json> | null

function asDetail(value: Json): Detail {
    return value && typeof value === 'object' && !Array.isArray(value) ?
            value
        :   null
}

export function describeEvent(event: EventRecord, withTarget = true): string {
    const detail = asDetail(event.detail)
    const what =
        event.findingTitle ?
            `${event.appId ?? 'app'}, ${event.findingTitle}`
        :   (event.appId ?? '')
    const reason =
        typeof detail?.reason === 'string' ? ` (reason: ${detail.reason})` : ''
    const to = typeof detail?.to === 'string' ? detail.to : null
    const from = typeof detail?.from === 'string' ? detail.from : null
    const cleared =
        typeof detail?.clearedIntent === 'string' ? detail.clearedIntent : null
    const by = event.actor === 'user' ? 'you' : event.actor
    const line = (text: string) =>
        withTarget && what ? `${text}: ${what}` : text

    switch (event.action) {
        case 'detected':
            return line('found')
        case 'reappeared':
            return line('came back')
        case 'members_changed':
            return line(
                typeof detail?.text === 'string' ? detail.text : 'list changed',
            )
        case 'grouped':
            return line('now part of a group finding')
        case 'approve':
            return line('you approved')
        case 'reject':
            return line(`you rejected${reason}`)
        case 'undo':
            return line(`you asked to undo${reason}`)
        case 'fix':
            return line('you asked for a fix')
        case 'intent_cleared':
            return line('you cancelled a pending request')
        case 'paused':
            return 'you paused everything'
        case 'resumed':
            return 'you resumed everything'
        case 'app_paused':
            return `you paused ${event.appId}`
        case 'app_resumed':
            return `you resumed ${event.appId}`
        case 'app_added':
            return `added ${event.appId}`
        case 'app_removed':
            return `removed ${event.appId}`
    }
    switch (to) {
        case 'queued':
            return line('fix queued')
        case 'fixing':
            return line('fix started')
        case 'proposed':
            return line('fix proposed')
        case 'merged':
            return line(
                cleared === 'approve' ?
                    'merged after your approval'
                :   'merged alone',
            )
        case 'reverted':
            return line(
                cleared === 'undo' ? 'undone at your request' : 'reverted',
            )
        case 'needs_you':
            return line('needs you')
        case 'gave_up':
            return line('gave up')
        case 'resolved':
            return line('no longer reported')
        case 'dismissed':
            return line(`dismissed by ${by}${reason}`)
        case 'open':
            return line(from === 'proposed' ? 'fix rejected' : 'reopened')
    }
    return line(`${by}: ${event.action.replaceAll('_', ' ')}`)
}

export type PackageView = {
    name: string
    installed: string
    severity: string
    rule: string
    scope: string
    how: string
    fix: string
    advisories: {
        id: string
        summary: string
        severity: string
        fixed: string
    }[]
}

export type EvidenceView =
    | { kind: 'packages'; rows: PackageView[] }
    | {
          kind: 'advisories'
          rows: { id: string; severity: string; fixed: string }[]
      }
    | { kind: 'age'; label: string; days: number; extra: [string, string][] }
    | {
          kind: 'ci'
          cls: string | null
          step: string | null
          log: string | null
          extra: [string, string][]
      }
    | { kind: 'path'; path: string }
    | { kind: 'pairs'; rows: [string, string][] }
    | { kind: 'none' }

const text = (value: Json | undefined): string | null =>
    value === undefined || value === null ? null
    : typeof value === 'string' ? value
    : typeof value === 'number' || typeof value === 'boolean' ? String(value)
    : JSON.stringify(value)

function pick(
    object: Record<string, Json>,
    ...keys: string[]
): Json | undefined {
    for (const key of keys) if (object[key] !== undefined) return object[key]
    return undefined
}

function pairs(
    detector: string,
    object: Record<string, Json>,
    skip: string[] = [],
): [string, string][] {
    return evidenceRows(detector, object, skip).map((row) => [
        row.label,
        row.value,
    ])
}

export function trimLog(log: string, lines = 40): string {
    const all = log.trimEnd().split('\n')
    return all.length <= lines ?
            all.join('\n')
        :   `…\n${all.slice(-lines).join('\n')}`
}

function packageView(raw: Json): PackageView {
    const row = asDetail(raw) as Record<string, Json>
    const path = Array.isArray(row.path) ? row.path.map(String) : []
    const advisories = Array.isArray(row.advisories) ? row.advisories : []
    return {
        name: text(row.name) ?? '',
        installed: text(row.installed) ?? '',
        severity: text(row.severity) ?? '',
        rule: text(row.rule) ?? '',
        scope: text(row.scope) ?? '',
        how:
            row.direct === true ? 'direct dependency'
            : path.length > 0 ? `brought in by ${path.join(' > ')}`
            : 'transitive dependency',
        fix:
            typeof row.fixedIn === 'string' ?
                `update to ${row.fixedIn}`
            :   'not fixable by an update',
        advisories: advisories.map((item) => {
            const a = asDetail(item) as Record<string, Json>
            return {
                id: text(a.id) ?? '',
                summary: text(a.summary) ?? '',
                severity: text(a.severity) ?? '',
                fixed: text(a.fixed) ?? 'no fix yet',
            }
        }),
    }
}

export function evidenceView(finding: FindingSummary): EvidenceView {
    const evidence = finding.evidence
    if (evidence === null || evidence === undefined) return { kind: 'none' }
    const packages = asDetail(evidence)?.packages
    if (
        Array.isArray(packages)
        && packages.length > 0
        && packages.every(
            (row) =>
                asDetail(row)?.name !== undefined
                && Array.isArray(asDetail(row)?.advisories),
        )
    )
        return { kind: 'packages', rows: packages.map(packageView) }
    const list =
        Array.isArray(evidence) ? evidence
        : asDetail(evidence) && Array.isArray(asDetail(evidence)?.advisories) ?
            (asDetail(evidence)?.advisories as Json[])
        :   null
    if (
        list
        && list.length > 0
        && list.every(
            (row) =>
                asDetail(row)
                && pick(
                    asDetail(row) as Record<string, Json>,
                    'id',
                    'ghsa',
                    'cve',
                ) !== undefined,
        )
    ) {
        return {
            kind: 'advisories',
            rows: list.map((raw) => {
                const row = asDetail(raw) as Record<string, Json>
                return {
                    id: text(pick(row, 'id', 'ghsa', 'cve')) ?? '',
                    severity: text(pick(row, 'severity')) ?? '',
                    fixed:
                        text(
                            pick(
                                row,
                                'fixed',
                                'fixedVersion',
                                'fixedIn',
                                'fixed_in',
                                'fixed_version',
                            ),
                        ) ?? 'no fix yet',
                }
            }),
        }
    }
    const object = asDetail(evidence)
    if (!object)
        return { kind: 'pairs', rows: [['evidence', text(evidence) ?? '']] }
    const age = pick(object, 'ageDays', 'age_days', 'age')
    if (typeof age === 'number')
        return {
            kind: 'age',
            label:
                text(pick(object, 'input', 'name', 'package'))
                ?? finding.subject,
            days: age,
            extra: pairs(finding.detector, object, [
                'ageDays',
                'age_days',
                'age',
                'input',
                'name',
                'package',
            ]),
        }
    const log = pick(object, 'log', 'logTail', 'log_tail')
    const step = pick(object, 'failedStep', 'failed_step', 'step')
    const cls = pick(object, 'class', 'failureClass')
    if (typeof log === 'string' || step !== undefined || cls !== undefined)
        return {
            kind: 'ci',
            cls: text(cls),
            step: text(step),
            log: typeof log === 'string' ? trimLog(log) : null,
            extra: pairs(finding.detector, object, [
                'log',
                'logTail',
                'log_tail',
                'failedStep',
                'failed_step',
                'step',
                'class',
                'failureClass',
            ]),
        }
    const keys = Object.keys(object)
    const path = pick(object, 'path', 'file')
    if (keys.length === 1 && typeof path === 'string')
        return { kind: 'path', path }
    return { kind: 'pairs', rows: pairs(finding.detector, object) }
}

export function policyLines(policy: {
    mode: string
    autoMerge: string[]
    maxFixesPerDay: number
    maxAttempts: number
    budgetUsdPerFix: number
}): { label: string; value: string; toml: string }[] {
    const modeText: Record<string, string> = {
        report: 'only reports, never touches the repo',
        propose: 'opens a branch and waits for your approval',
        auto: 'merges alone what the list below allows, the rest waits for you',
    }
    return [
        {
            label: 'Mode',
            value: `${policy.mode}: ${modeText[policy.mode] ?? ''}`,
            toml: `mode = "${policy.mode}"`,
        },
        {
            label: 'Merges alone',
            value:
                policy.autoMerge.length ?
                    policy.autoMerge.join(', ')
                :   'nothing in particular',
            toml: `autoMerge = ${JSON.stringify(policy.autoMerge)}`,
        },
        {
            label: 'Fixes per day',
            value: String(policy.maxFixesPerDay),
            toml: `maxFixesPerDay = ${policy.maxFixesPerDay}`,
        },
        {
            label: 'Attempts per finding',
            value: String(policy.maxAttempts),
            toml: `maxAttempts = ${policy.maxAttempts}`,
        },
        {
            label: 'Agent budget per fix',
            value: usd(policy.budgetUsdPerFix),
            toml: `budgetUsdPerFix = ${policy.budgetUsdPerFix}`,
        },
    ]
}
