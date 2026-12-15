export type Leak = {
    RuleID: string
    Description?: string
    File: string
    StartLine: number
    StartColumn?: number
    EndColumn?: number
    Entropy?: number
    Commit?: string
    Date?: string
}

export type Verdict = {
    rule: string
    reason: string
    severity: 'high' | 'info' | null
}

export type Subject = {
    leak: Leak
    line: string | null
    window: string
    value: string | null
    tracked: string[]
    fixture: boolean
}

type Rule = {
    id: string
    judge(subject: Subject): Omit<Verdict, 'rule'> | undefined
}

const GENERIC_RULES = new Set(['generic-api-key'])
const MIN_ENTROPY = 3.5
const MIN_LENGTH = 16

const PUBLISHABLE = /^(?:pk_(?:live|test)_|sb_publishable_|phc_|ca-pub-)/
const SHORTCUT =
    /^(?:(?:ctrl|control|alt|option|shift|cmd|command|meta|super|mod|win)\s*\+\s*)+\S+$/i
const DUMMY = [
    /EXAMPLE/i,
    /^x{6,}$/i,
    /(?:^|[-_])x{4,}(?:[-_]|$)/i,
    /your[-_ ]?(?:api[-_ ]?)?(?:key|token|secret)/i,
    /change[-_ ]?me|dummy|placeholder|not[-_ ]?a[-_ ]?real|fake[-_ ]?(?:key|token|secret)/i,
    /^<.*>$|^\$\{.*\}$|^\{\{.*\}\}$/,
    /^(.)\1{7,}$/,
]

export function entropy(value: string): number {
    const counts = new Map<string, number>()
    for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1)
    let bits = 0
    for (const count of counts.values()) {
        const p = count / value.length
        bits -= p * Math.log2(p)
    }
    return bits
}

const TEST_DIR =
    /(?:^|\/)(?:tests?|__tests__|specs?|e2e|fixtures?|__fixtures__|testdata|mocks?|__mocks__|examples?|samples?|docs?|documentation)\//i
const TEST_FILE =
    /(?:^|\/)(?:[^/]*\.(?:test|spec)\.[^/]+|test_[^/]*|[^/]*_test\.[^/]+|[^/]*\.(?:md|mdx|rst|adoc)|\.env\.(?:example|sample|template)|[^/]*\.(?:example|sample)(?:\.[^/]+)?)$/i

export function isTestPath(path: string): boolean {
    return TEST_DIR.test(path) || TEST_FILE.test(path)
}

function isIdentifier(value: string): boolean {
    if (/^[A-Za-z]+$/.test(value)) return true
    if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return true
    if (/^[a-z]+(?:[A-Z][a-z]+)+\d{0,2}$/.test(value)) return true
    const parts = value.split(/[-_.]/)
    return (
        parts.length > 1
        && parts.every((part) => /^(?:[a-z]+\d{0,2}|\d{1,3})$/i.test(part))
    )
}

function isPath(value: string): boolean {
    return (
        /^(?:\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(value)
        || /^[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]{1,5}$/.test(value)
        || /^[a-z][\w-]*(?:\/[a-z][\w.-]*)+$/.test(value)
    )
}

function looksLikeKey(token: string): boolean {
    return (
        token.length >= MIN_LENGTH
        && !SHORTCUT.test(token)
        && !isIdentifier(token)
        && !isPath(token)
        && /\d/.test(token)
        && /[A-Za-z]/.test(token)
        && entropy(token) >= MIN_ENTROPY
    )
}

const TOKEN = /[^"'`\s,;:=()[\]{}<>]+/g

export function matchedValue(line: string | null, leak: Leak): string | null {
    if (line === null || !leak.StartColumn || !leak.EndColumn) return null
    const from = leak.StartColumn - 2
    const to = leak.EndColumn + 1
    const tokens = [...line.matchAll(TOKEN)]
        .filter(
            (match) =>
                match.index + match[0].length >= from && match.index <= to,
        )
        .map((match) => match[0])
        .filter((token) => token.length >= 8)
    const keys = tokens.filter(looksLikeKey)
    if (keys.length > 0)
        return keys.toSorted((a, b) => entropy(b) - entropy(a))[0] as string
    return tokens.toSorted((a, b) => b.length - a.length)[0] ?? null
}

export function redact(value: string | null): string {
    if (!value) return '[redacted]'
    return `${value.slice(0, Math.min(4, Math.floor(value.length / 4)))}… (${value.length} characters)`
}

const ALGOLIA_SEARCH =
    /\/indexes\/[^/\s]+\/query|\/1\/indexes\/\*\/queries|search[-_ ]?only|searchclient|algoliasearch|searchapikey|search[-_]?key|instantsearch/i

export const RULES: Rule[] = [
    {
        id: 'public-by-design',
        judge({ window, value, line, tracked }) {
            if (/indexnow/i.test(window))
                return {
                    reason: 'an IndexNow key is published on purpose',
                    severity: null,
                }
            if (/algolia/i.test(window) && ALGOLIA_SEARCH.test(window))
                return {
                    reason: 'an Algolia search-only key is public by design',
                    severity: null,
                }
            const tokens =
                value !== null ?
                    [value]
                :   (line?.match(/[A-Za-z0-9_-]{16,}/g) ?? [])
            const publishable = tokens.find((token) => PUBLISHABLE.test(token))
            if (publishable)
                return {
                    reason: 'a publishable key is public by design',
                    severity: null,
                }
            if (
                tokens.some((token) =>
                    tracked.some((file) => file.endsWith(`${token}.txt`)),
                )
            )
                return {
                    reason: 'the key is served as a public file',
                    severity: null,
                }
            return undefined
        },
    },
    {
        id: 'documented-dummy',
        judge({ value }) {
            if (value !== null && DUMMY.some((pattern) => pattern.test(value)))
                return {
                    reason: 'a documented dummy value',
                    severity: null,
                }
            return undefined
        },
    },
    {
        id: 'provider-pattern',
        judge({ leak }) {
            if (GENERIC_RULES.has(leak.RuleID)) return undefined
            return {
                reason: `${leak.RuleID} is a provider-specific pattern`,
                severity: 'high',
            }
        },
    },
    {
        id: 'not-a-key-shape',
        judge({ value, leak }) {
            const token =
                value ?? (leak.Entropy === undefined ? null : `${leak.Entropy}`)
            if (value === null) {
                if (token !== null && Number(token) < MIN_ENTROPY)
                    return { reason: 'low entropy', severity: null }
                return undefined
            }
            if (looksLikeKey(value)) return undefined
            return {
                reason: 'the value is a word, a path, a shortcut, an identifier or too regular to be a key',
                severity: null,
            }
        },
    },
    {
        id: 'test-path',
        judge({ fixture }) {
            if (fixture)
                return {
                    reason: 'it sits where tests, fixtures, mocks, examples or docs live',
                    severity: 'info',
                }
            return undefined
        },
    },
    {
        id: 'generic-high-entropy',
        judge() {
            return {
                reason: 'a high-entropy value assigned to a key-like name',
                severity: 'high',
            }
        },
    },
]

export function judge(subject: Subject): Verdict {
    for (const rule of RULES) {
        const verdict = rule.judge(subject)
        if (verdict) return { rule: rule.id, ...verdict }
    }
    return { rule: 'generic-high-entropy', reason: '', severity: 'high' }
}
