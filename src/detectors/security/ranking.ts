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

export type Ranking = { severity: Severity; rules: string[] }

export function rank(input: {
    scores: (number | null)[]
    cves: readonly string[]
    dev: boolean
    feeds: Feeds
}): Ranking {
    const known = input.scores.filter((s): s is number => s !== null)
    const top = known.length > 0 ? Math.max(...known) : null
    let severity = cvssSeverity(top)
    const rules = [
        top === null ?
            'no CVSS score published: medium'
        :   `highest CVSS ${top}: ${severity}`,
    ]
    const kev = input.cves.filter((cve) => input.feeds.kev?.has(cve))
    if (kev.length > 0) {
        severity = 'critical'
        rules.push(`in CISA KEV (${kev.join(', ')}): critical`)
    }
    const likely = input.cves.filter(
        (cve) => (input.feeds.epss?.get(cve) ?? 0) >= EPSS_RAISE_AT,
    )
    if (likely.length > 0) {
        severity = shift(severity, 1)
        rules.push(
            `EPSS ${EPSS_RAISE_AT} or more (${likely.join(', ')}): raised one step to ${severity}`,
        )
    }
    if (input.dev) {
        severity = shift(severity, -1)
        rules.push(`dev-only dependency: lowered one step to ${severity}`)
    }
    rules.push(...input.feeds.notes)
    return { severity, rules }
}
