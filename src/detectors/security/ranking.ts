import type { Ctx } from '../../core/ctx.ts'
import type { Severity } from '../../core/types.ts'

export const KEV_URL =
    'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json'
const EPSS_URL = 'https://api.first.org/data/v1/epss'
const DAY_MS = 24 * 60 * 60 * 1000
const EPSS_BATCH = 100

export const epssKey = (batch: readonly string[]): string =>
    `epss-${Bun.hash(batch.join(',')).toString(16)}.json`
export const epssUrl = (batch: readonly string[]): string =>
    `${EPSS_URL}?cve=${batch.join(',')}`
export const EPSS_RAISE_AT = 0.1

const ORDER: Severity[] = ['info', 'low', 'medium', 'high', 'critical']

export type Feeds = {
    kev: Set<string> | null
    epss: Map<string, number> | null
    notes: string[]
}

async function cachedJson(
    ctx: Ctx,
    key: string,
    url: string,
): Promise<unknown> {
    const hit = await ctx.cache.read(key)
    if (hit && ctx.now().getTime() - hit.at.getTime() < DAY_MS)
        return JSON.parse(hit.text)
    const response = await ctx.fetch(url)
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    const text = await response.text()
    const parsed: unknown = JSON.parse(text)
    await ctx.cache.write(key, text)
    return parsed
}

export async function loadFeeds(
    ctx: Ctx,
    cves: readonly string[],
): Promise<Feeds> {
    const feeds: Feeds = { kev: null, epss: null, notes: [] }
    try {
        const json = (await cachedJson(ctx, 'kev.json', KEV_URL)) as {
            vulnerabilities: { cveID: string }[]
        }
        feeds.kev = new Set(json.vulnerabilities.map((v) => v.cveID))
    } catch (error) {
        feeds.notes.push(`KEV feed unavailable: ${(error as Error).message}`)
    }
    if (cves.length === 0) return feeds
    try {
        const scores = new Map<string, number>()
        const sorted = [...new Set(cves)].toSorted()
        for (let i = 0; i < sorted.length; i += EPSS_BATCH) {
            const batch = sorted.slice(i, i + EPSS_BATCH)
            const json = (await cachedJson(
                ctx,
                epssKey(batch),
                epssUrl(batch),
            )) as { data: { cve: string; epss: string }[] }
            for (const row of json.data) scores.set(row.cve, Number(row.epss))
        }
        feeds.epss = scores
    } catch (error) {
        feeds.notes.push(`EPSS feed unavailable: ${(error as Error).message}`)
    }
    return feeds
}

export function cvssSeverity(score: number | null): Severity {
    if (score === null) return 'medium'
    if (score >= 9) return 'critical'
    if (score >= 7) return 'high'
    if (score >= 4) return 'medium'
    return score > 0 ? 'low' : 'info'
}

function shift(severity: Severity, by: number): Severity {
    const index = ORDER.indexOf(severity) + by
    return ORDER[Math.min(Math.max(index, 0), ORDER.length - 1)] as Severity
}

const cap = (severity: Severity, top: Severity): Severity =>
    ORDER.indexOf(severity) > ORDER.indexOf(top) ? top : severity

export type RuleId =
    | 'cvss'
    | 'notice'
    | 'kev'
    | 'epss'
    | 'other-platform'
    | 'build-tool-dos'
    | 'dev-only'

export type AdvisoryFacts = {
    scores: (number | null)[]
    cves: readonly string[]
    summary: string
    notice: boolean
    platform: string | null
    dev: boolean
    feeds: Feeds
}

export type Ranking = {
    severity: Severity
    rules: string[]
    decidedBy: RuleId
}

type Step = { severity: Severity; note: string } | null
type Rule = {
    id: RuleId
    apply(input: AdvisoryFacts, severity: Severity): Step
}

const DENIAL_OF_SERVICE =
    /denial.of.service|\bredos\b|resource exhaustion|infinite loop|excessive (memory|cpu)/i

export const RULES: Rule[] = [
    {
        id: 'cvss',
        apply(input) {
            const known = input.scores.filter((s): s is number => s !== null)
            const top = known.length > 0 ? Math.max(...known) : null
            const severity = cvssSeverity(top)
            return {
                severity,
                note:
                    top === null ?
                        'no CVSS score published: medium'
                    :   `highest CVSS ${top}: ${severity}`,
            }
        },
    },
    {
        id: 'notice',
        apply: (input) =>
            input.notice ?
                {
                    severity: 'info',
                    note: 'an informational notice (unmaintained or unsound), not a vulnerability: info',
                }
            :   null,
    },
    {
        id: 'kev',
        apply(input, severity) {
            const kev = input.cves.filter((cve) => input.feeds.kev?.has(cve))
            if (input.notice || kev.length === 0) return null
            return {
                severity: severity === 'critical' ? severity : 'critical',
                note: `in CISA KEV (${kev.join(', ')}): critical`,
            }
        },
    },
    {
        id: 'epss',
        apply(input, severity) {
            const likely = input.cves.filter(
                (cve) => (input.feeds.epss?.get(cve) ?? 0) >= EPSS_RAISE_AT,
            )
            if (input.notice || likely.length === 0) return null
            const raised = shift(severity, 1)
            return {
                severity: raised,
                note: `EPSS ${EPSS_RAISE_AT} or more (${likely.join(', ')}): raised one step to ${raised}`,
            }
        },
    },
    {
        id: 'other-platform',
        apply(input, severity) {
            if (input.notice || !input.platform) return null
            const lowered = shift(severity, -2)
            return {
                severity: lowered,
                note: `only affects ${input.platform}: lowered two steps to ${lowered}`,
            }
        },
    },
    {
        id: 'build-tool-dos',
        apply(input, severity) {
            if (
                input.notice
                || !input.dev
                || !DENIAL_OF_SERVICE.test(input.summary)
            )
                return null
            const lowered = shift(severity, -1)
            return {
                severity: lowered,
                note: `a denial of service in a build-time tool: lowered one step to ${lowered}`,
            }
        },
    },
    {
        id: 'dev-only',
        apply(input, severity) {
            if (input.notice || !input.dev) return null
            const lowered = cap(shift(severity, -1), 'medium')
            return {
                severity: lowered,
                note: `development-only dependency: lowered one step, never above medium: ${lowered}`,
            }
        },
    },
]

export function rankAdvisory(input: AdvisoryFacts): Ranking {
    let severity: Severity = 'medium'
    let decidedBy: RuleId = 'cvss'
    const rules: string[] = []
    for (const rule of RULES) {
        const step = rule.apply(input, severity)
        if (!step) continue
        if (step.severity !== severity || rule.id === 'cvss')
            decidedBy = rule.id
        severity = step.severity
        rules.push(`${rule.id}: ${step.note}`)
    }
    rules.push(...input.feeds.notes)
    return { severity, rules, decidedBy }
}

export const worst = (severities: Severity[]): Severity =>
    severities.toSorted((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a))[0]
    ?? 'info'
