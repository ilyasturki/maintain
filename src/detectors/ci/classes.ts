export type FailureClass =
    | 'nix-hash-mismatch'
    | 'permissions'
    | 'oom'
    | 'infra'
    | 'e2e-timeout'
    | 'lint-format'
    | 'unknown'

export const FAILURE_WORDS: Record<FailureClass | 'flaky', string> = {
    'nix-hash-mismatch': 'a nix hash is out of date',
    permissions: 'the workflow lacks a permission',
    oom: 'out of memory',
    infra: 'a runner or network failure',
    'e2e-timeout': 'a browser test timed out',
    'lint-format': 'lint or formatting',
    flaky: 'passes on a rerun',
    unknown: 'cause not recognised',
}

type Entry = { class: FailureClass; pattern: RegExp }

// First match wins: the specific causes come before the broad ones.
export const FAILURE_PATTERNS: Entry[] = [
    { class: 'nix-hash-mismatch', pattern: /hash mismatch[\s\S]*specified:/i },
    {
        class: 'permissions',
        pattern:
            /Resource not accessible by integration|not permitted to create or approve pull requests|refusing to allow a GitHub App to create or update workflow/i,
    },
    {
        class: 'oom',
        pattern:
            /exit(?:ed with)? code 137\b|\bKilled\b|signal: killed|out of memory|JavaScript heap out of memory/i,
    },
    {
        class: 'infra',
        pattern:
            /runner has received a shutdown signal|lost communication with the server|The hosted runner encountered an error|API rate limit exceeded|\bHTTP 429\b|Too Many Requests|ETIMEDOUT|ECONNRESET|EAI_AGAIN|Temporary failure in name resolution|TLS handshake timeout|connection timed out|network is unreachable|\bHTTP 50[234]\b/i,
    },
    {
        class: 'e2e-timeout',
        pattern:
            /Test timeout of \d+ms exceeded|Timeout \d+ms exceeded|page\.\w+: Timeout|locator\.\w+: Timeout|waiting for (?:locator|selector)/i,
    },
    {
        class: 'lint-format',
        pattern:
            /Code style issues found|\bprettier\b.*--check|oxlint|\beslint\b|\bbiome\b|\bgofmt\b|cargo fmt|\bruff\b.*(?:format|check)|\bblack\b.*would reformat|Found \d+ (?:warnings?|errors?) and \d+ (?:warnings?|errors?)|\bformat\b.*(?:failed|check)/i,
    },
]

export function classifyLog(log: string): FailureClass {
    for (const entry of FAILURE_PATTERNS)
        if (entry.pattern.test(log)) return entry.class
    return 'unknown'
}

export const DEPRECATION_PATTERN =
    /Node\.js \d+ actions are deprecated|node\d+ is deprecated|deprecated.*(?:Node\.js|node\d+)|actions\/[\w-]+@v\d+.*deprecated|The following actions? uses? Node\.js version \d+/i

export const PERMISSIONS_FIX_ARGS = (repo: string): string[] => [
    'api',
    '-X',
    'PUT',
    `repos/${repo}/actions/permissions/workflow`,
    '-f',
    'default_workflow_permissions=write',
    '-F',
    'can_approve_pull_request_reviews=true',
]

export const RERUN_ADVICE = 'Rerun the failed jobs: this is not a code problem.'
