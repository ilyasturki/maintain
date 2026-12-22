import { evidenceRows } from '../../../src/core/evidence.ts'
import {
    ACTOR_WORDS,
    STATE_WORDS,
    checksLine,
    proofWords,
} from '../../../src/api/labels.ts'
import type {
    DaemonState,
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

export const WATCHER_NAMES: Record<string, string> = {
    security: 'Security watcher',
    deps: 'Dependency watcher',
    ci: 'CI watcher',
    hygiene: 'Hygiene watcher',
    prod: 'Production watcher',
    release: 'Release watcher',
    review: 'Monthly review',
    jobs: 'Your own jobs',
}

export const STATE_NAMES = STATE_WORDS

export { checksLine, proofWords }

export function inAbout(seconds: number | null | undefined): string {
    if (seconds === null || seconds === undefined || seconds < 8)
        return 'any moment now'
    if (seconds < 90) return `in about ${Math.round(seconds / 5) * 5} s`
    return `in about ${Math.round(seconds / 60)} min`
}

export function inMinutes(iso: string | null, now = Date.now()): string {
    if (!iso) return 'after its first run'
    const minutes = Math.round((Date.parse(iso) - now) / 60_000)
    if (minutes <= 0) return 'any moment now'
    if (minutes < 60) return `in ${minutes} min`
    const hours = Math.round(minutes / 60)
    if (hours < 36) return `in ${hours} h`
    const days = Math.round(hours / 24)
    return `in ${days} ${days === 1 ? 'day' : 'days'}`
}

const LEAD = {
    approve: 'Approved',
    reject: 'Rejected',
    undo: 'Undo requested',
    fix: 'Fix requested',
} as const
const DOING = {
    approve: 'merging',
    reject: 'settling',
    undo: 'reverting',
    fix: 'starting',
} as const

export function pendingLine(
    intent: string,
    idea: boolean,
    daemon: DaemonState | undefined,
): string {
    const key = intent as keyof typeof LEAD
    if (!(key in LEAD)) return ''
    const doing = key === 'approve' && idea ? 'building' : DOING[key]
    if (!daemon?.running)
        return key === 'fix' ? 'Fixing…' : (
                `${doing[0]?.toUpperCase()}${doing.slice(1)}…`
            )
    return `${LEAD[key]}, ${doing} on the next pass, ${inAbout(daemon.nextPassSeconds)}`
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

const word = (value: string | null) =>
    value === null ? 'not chosen' : value.replaceAll('_', ' ')

const BARE_STATES: Record<string, string> = {
    'came back': 'The finding came back after it was resolved',
    rejected: 'The fix was rejected',
    'merged alone': 'The fix was merged without waiting for you',
    'needs you': 'The finding now needs you',
    'gave up': 'The agent gave up on this finding',
    reopened: 'The finding was reopened',
    'fix queued': 'A fix was queued',
    'fix started': 'A fix was started',
    'fix proposed': 'A fix was proposed for you to approve',
    reverted: 'The change was reverted',
    'no longer reported': 'The watcher no longer reports this finding',
    'approval blocked': 'Your approval was blocked',
}

export function describeEvent(
    event: EventRecord,
    withTarget = true,
    watcher: string | null = null,
): string {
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
    const by = ACTOR_WORDS[event.actor] ?? event.actor
    const line = (text: string) => {
        if (withTarget) return what ? `${text}: ${what}` : text
        if (text === 'found')
            return watcher ?
                    `First seen by the ${watcher.replace(/^[A-Z][a-z]/, (m) => m.toLowerCase())}`
                :   'First seen by a watcher'
        const sentence = BARE_STATES[text] ?? text
        return sentence.charAt(0).toUpperCase() + sentence.slice(1)
    }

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
        case 'intent_failed':
            return line(
                `could not do what you asked${
                    typeof detail?.reason === 'string' ?
                        ` (${detail.reason})`
                    :   ''
                }`,
            )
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
        case 'mode_changed':
            return `${event.appId}: mode changed from ${word(from)} to ${word(to)}`
        case 'tier_changed':
            return `${event.appId}: tier changed from ${word(from)} to ${word(to)}`
        case 'proof_passed':
            return line('a check passed')
        case 'proof_failed':
            return line('a check failed')
        case 'rejected':
            return line('rejected')
        case 'merged_alone':
            return line('merged alone')
        case 'branch_pushed':
            return line('the change was pushed to a branch')
        case 'pr_opened':
            return line('a pull request was opened')
        case 'fix_started':
            return line('fix started')
        case 'committed':
            return line('the change was committed')
        case 'clone_ready':
            return line('a working copy was prepared')
        case 'approve_blocked':
            return line('approval blocked')
        case 'undo_failed':
            return line('the undo did not work')
        case 'watch_green':
            return line('still healthy after the merge')
        case 'watch_expired':
            return line('the watch after the merge ended quietly')
        case 'reverted_by_watch':
            return line('reverted because production turned red')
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

export type EventLine = {
    key: number
    ts: string
    findingId: string | null
    text: string
}

export function groupEvents(
    events: EventRecord[],
    withTarget = true,
    watcher: string | null = null,
): EventLine[] {
    const lines: (EventLine & { count: number; kind: string })[] = []
    for (const event of events) {
        const proof =
            event.action === 'proof_passed' || event.action === 'proof_failed'
        const kind =
            proof ? event.action : describeEvent(event, withTarget, watcher)
        const last = lines.at(-1)
        if (last && last.kind === kind && last.findingId === event.findingId) {
            last.count++
            continue
        }
        lines.push({
            key: event.id,
            ts: event.ts,
            findingId: event.findingId,
            text: proof ? '' : kind,
            count: 1,
            kind,
        })
    }
    return lines.map((line) => {
        if (line.kind === 'proof_passed' || line.kind === 'proof_failed')
            return {
                ...line,
                text: checksLine(
                    Array.from({ length: line.count }, () => ({
                        name: '',
                        ok: line.kind === 'proof_passed',
                    })),
                ),
            }
        return line.count > 1 ?
                { ...line, text: `${line.text} (${line.count} times)` }
            :   line
    })
}

export type PackageView = {
    name: string
    installed: string
    severity: string
    rule: string
    scope: string
    production: boolean
    notice: boolean
    broughtBy: string
    fixedIn: string | null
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
    const scope = text(row.scope) ?? 'unknown'
    return {
        name: text(row.name) ?? '',
        installed: text(row.installed) ?? '',
        severity: text(row.severity) ?? '',
        rule: text(row.rule) ?? '',
        scope,
        production: scope !== 'development',
        notice: row.notice === true,
        broughtBy:
            row.direct === true ? 'your own dependency'
            : typeof row.via === 'string' && row.via ? row.via
            : path.length > 1 ? path.slice(0, -1).join(' > ')
            : 'not known',
        fixedIn: typeof row.fixedIn === 'string' ? row.fixedIn : null,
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

export function checkItems(proofs: Proof[]): { text: string; ok: boolean }[] {
    return proofs.map((proof) => {
        const words = proofWords(proof.name)
        const name = `${words.charAt(0).toUpperCase()}${words.slice(1)}`
        const detail = proof.detail
            .replace(/^(pass|green|clean|ok)$/i, '')
            .trim()
        if (proof.level === 'not-run')
            return { text: `${name}: not run`, ok: false }
        if (proof.level === 'amber')
            return { text: `${name}: flagged ${detail}`.trim(), ok: false }
        if (!proof.ok)
            return { text: `${name}: failed ${detail}`.trim(), ok: false }
        return { text: detail ? `${name} (${detail})` : name, ok: true }
    })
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

const MERGE_KINDS: Record<string, string> = {
    'deps/outdated:patch': 'patch updates',
    'deps/outdated:minor': 'minor updates',
    'deps/flake-input-stale': 'flake updates',
    'deps/nix-hash-stale': 'nix hash refreshes',
    'deps/lockfile-drift': 'lockfile repairs',
    'security/vuln': 'security updates',
    'hygiene/no-gitignore': 'a missing .gitignore',
    '*': 'everything it changes itself, within the freedom you gave',
    'ci/bot-pr:patch': 'robot pull requests (patch)',
    'ci/bot-pr:minor': 'robot pull requests (minor)',
    'ci/bot-pr:close': 'closing replaced robot pull requests',
}

function mergeKindWords(kind: string): string {
    return MERGE_KINDS[kind] ?? kind
}

export function policyLines(policy: {
    autoMerge: string[]
    maxFixesPerDay: number
    maxAttempts: number
    budgetUsdPerFix: number
}): { label: string; value: string; toml: string }[] {
    return [
        {
            label: 'Merges alone',
            value:
                policy.autoMerge.length ?
                    policy.autoMerge.map(mergeKindWords).join(', ')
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
