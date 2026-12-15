import type { Json } from './types.ts'

export type EvidenceRow = { label: string; value: string }

const COMMON: Record<string, string> = {
    ageDays: 'Age in days',
    idleDays: 'Days without activity',
    runId: 'Run',
    url: 'Link',
    lastRun: 'Last run',
    lastCommit: 'Last commit',
    failedJobs: 'Failed jobs',
    headCommit: 'Head commit',
    packageManager: 'Package manager',
}

export const EVIDENCE_LABELS: Record<string, Record<string, string>> = {
    'ci/missing': {
        testCount: 'Test files',
        testFiles: 'Examples',
        template: 'Workflow template',
        commands: 'Commands it would run',
        leftOut: 'Left out',
        reason: 'Why',
        workflows: 'Workflows',
    },
    'ci/not-running': { workflows: 'Workflows', reason: 'Why' },
    'ci/silent': {
        workflows: 'Workflows',
        commits: 'Commits since',
        windowDays: 'Window in days',
        lastRun: 'Last run',
    },
    'ci/red': { since: 'Red since', path: 'Workflow file', class: 'Kind' },
    'ci/flaky': {
        runs: 'Runs looked at',
        pairs: 'Flips between pass and fail',
    },
    'ci/deprecated-runtime': {
        class: 'Kind',
        workflow: 'Workflow file',
        messages: 'Warnings',
    },
    'ci/update-branch-red': {
        branch: 'Branch',
        workflows: 'Failing workflows',
    },
    'ci/stale-pr': { number: 'Pull request', checks: 'Checks' },
    'ci/bot-pr': { number: 'Pull request', checks: 'Checks' },
    'deps/lockfile-missing': {
        manifest: 'Manifest',
        lockfile: 'Lockfile',
        missing: 'Missing from the lockfile',
        changed: 'Changed since the lockfile',
    },
    'deps/lockfile-drift': {
        manifest: 'Manifest',
        expected: 'Expected lockfile',
    },
    'deps/flake-input-stale': {
        input: 'Input',
        lockfile: 'Lockfile',
        rev: 'Locked revision',
        lastModified: 'Last updated',
        alsoOld: 'Other old inputs',
    },
    'deps/outdated': {
        manifest: 'Manifest',
        ecosystem: 'Ecosystem',
        class: 'Kind of update',
        waiting: 'Held back',
    },
    'deps/runtime-eol': {
        file: 'File',
        runtime: 'Runtime',
        pinned: 'Pinned to',
        cycle: 'Release line',
        eol: 'End of life',
        tableTakenOn: 'Dates taken on',
    },
    'hygiene/unpushed': { count: 'Commits', oldest: 'Oldest', head: 'Latest' },
    'hygiene/dirty': {
        count: 'Changed files',
        oldestFile: 'Oldest change',
        oldest: 'Changed since',
        files: 'Files',
    },
    'hygiene/stale': { suggestedTier: 'Suggested tier', tier: 'Tier' },
    'hygiene/config-overreach': { keys: 'Settings ignored' },
    'hygiene/large-file': { path: 'File', bytes: 'Size in bytes' },
    'hygiene/no-gitignore': { template: 'Template' },
    'hygiene/no-license': { repo: 'Repository', private: 'Private' },
    'hygiene/no-readme': { root: 'Folder' },
    'hygiene/no-remote': { root: 'Folder' },
    'security/secret': {
        rule: 'Rule',
        description: 'What it looks like',
        file: 'File',
        fixture: 'Test data',
        lines: 'Lines',
        preview: 'Value',
    },
    'security/secret-file': {
        file: 'File',
        reason: 'Why',
        fixture: 'Test data',
    },
    'security/history-secret': {
        rule: 'Rule',
        file: 'File',
        needsRotation: 'Needs rotating',
        commits: 'Commits',
    },
    'security/workflow-risk': { workflows: 'Workflows' },
    'security/vuln': {
        lockfile: 'Lockfile',
        severityRule: 'Severity decided by',
        scopes: 'Packages by use',
        reason: 'Why',
        notes: 'Notes',
    },
    'prod/tls': {
        host: 'Host',
        validTo: 'Valid until',
        days: 'Days left',
        hostnameOk: 'Name matches',
        authorized: 'Trusted',
    },
}

const HIDDEN = new Set([
    'members',
    'severityRules',
    'allowLine',
    'packages',
    'advisories',
    'log',
    'logTail',
])

export function humanise(key: string): string {
    const words = key
        .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replaceAll(/[_-]+/g, ' ')
        .toLowerCase()
        .trim()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

export function labelOf(detector: string, key: string): string {
    return EVIDENCE_LABELS[detector]?.[key] ?? COMMON[key] ?? humanise(key)
}

function plainValue(value: Json, depth = 0): string {
    if (value === null) return ''
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean')
        return (
            typeof value === 'boolean' ?
                value ? 'yes'
                :   'no'
            :   String(value)
        )
    if (Array.isArray(value))
        return value
            .map((item) => plainValue(item, depth + 1))
            .filter(Boolean)
            .join(depth === 0 ? ', ' : ' / ')
    return Object.entries(value)
        .filter(([, item]) => item !== null)
        .map(([key, item]) =>
            depth > 1 ?
                plainValue(item, depth + 1)
            :   `${humanise(key).toLowerCase()} ${plainValue(item, depth + 1)}`,
        )
        .join(', ')
}

export function evidenceRows(
    detector: string,
    evidence: Json | undefined,
    skip: string[] = [],
): EvidenceRow[] {
    if (evidence === null || evidence === undefined) return []
    if (typeof evidence !== 'object' || Array.isArray(evidence))
        return [{ label: 'Evidence', value: plainValue(evidence) }]
    const rows: EvidenceRow[] = []
    for (const [key, value] of Object.entries(evidence)) {
        if (value === null || HIDDEN.has(key) || skip.includes(key)) continue
        const text = plainValue(value)
        if (text !== '')
            rows.push({ label: labelOf(detector, key), value: text })
    }
    return rows
}
