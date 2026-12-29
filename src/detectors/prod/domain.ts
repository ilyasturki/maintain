import type { Ctx } from '../../core/ctx.ts'
import { DAY_MS } from '../../core/settings.ts'
import { type Input, finding, plural, prodDetector } from './common.ts'
import { TIMEOUT_MS } from './net.ts'

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'])

const HOSTED =
    /\.(?:vercel\.app|pages\.dev|github\.io|netlify\.app|workers\.dev|herokuapp\.com|onrender\.com|fly\.dev|web\.app|firebaseapp\.com)$/i

export function registrable(host: string): string | null {
    if (/^[\d.]+$/.test(host) || host.includes(':')) return null
    if (HOSTED.test(host)) return null
    const labels = host.toLowerCase().split('.')
    if (labels.length < 2) return null
    const tld = labels.at(-1) as string
    const take =
        tld.length === 2 && SECOND_LEVEL.has(labels.at(-2) as string) ? 3 : 2
    return labels.slice(-take).join('.')
}

type Rdap = { expires: string | null; known: boolean }

async function lookup(ctx: Ctx, domain: string): Promise<Rdap> {
    const key = `prod-rdap-${domain}`
    const cached = await ctx.cache.read(key)
    if (cached && ctx.now().getTime() - cached.at.getTime() < DAY_MS)
        try {
            return JSON.parse(cached.text) as Rdap
        } catch {}
    let result: Rdap = { expires: null, known: false }
    try {
        const response = await ctx.fetch(`https://rdap.org/domain/${domain}`, {
            headers: { accept: 'application/rdap+json' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        if (response.ok) {
            const body = (await response.json()) as {
                events?: { eventAction?: string; eventDate?: string }[]
            }
            const date = body.events?.find(
                (e) => e.eventAction === 'expiration',
            )?.eventDate
            result = {
                expires: date && !Number.isNaN(Date.parse(date)) ? date : null,
                known: Boolean(date),
            }
        } else {
            await response.body?.cancel().catch(() => undefined)
            return result
        }
    } catch {
        return result
    }
    await ctx.cache.write(key, JSON.stringify(result))
    return result
}

export async function checkDomain(input: Input) {
    const { ctx } = input
    if (input.config.fromPage) return []
    const out = []
    const seen = new Set<string>()
    for (const origin of input.config.urls) {
        const domain = registrable(new URL(origin).hostname)
        if (!domain || seen.has(domain)) continue
        seen.add(domain)
        const { expires } = await lookup(ctx, domain)
        if (!expires) continue
        const days = Math.floor(
            (Date.parse(expires) - ctx.now().getTime()) / DAY_MS,
        )
        if (days >= 30) continue
        out.push(
            finding(
                'expiry',
                domain,
                days < 0 ? 'high' : 'medium',
                days < 0 ?
                    `The domain ${domain} has expired`
                :   `The domain ${domain} expires in ${plural(days, 'day')}`,
                `Its registration ends on ${expires.slice(0, 10)}.`,
                { domain, expires, days },
            ),
        )
    }
    return out
}

export const domain = prodDetector(
    'prod/domain',
    'The domain registration is not about to expire',
    checkDomain,
    { slow: true },
)
