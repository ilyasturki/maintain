import { DAY_MS } from '../../core/settings.ts'
import { type Input, finding, plural, prodDetector } from './common.ts'
import { isPrivateHost, resolvesPrivate } from './net.ts'

export async function checkTls(input: Input) {
    const { ctx } = input
    const out = []
    const seen = new Set<string>()
    for (const origin of input.config.urls) {
        const url = new URL(origin)
        if (url.protocol !== 'https:' || seen.has(url.host)) continue
        seen.add(url.host)
        const port = Number(url.port || 443)
        if (
            !isPrivateHost(url.hostname)
            && (await resolvesPrivate(ctx, url.hostname))
        )
            continue
        let peer
        try {
            peer = await ctx.tls.peer(url.hostname, port)
        } catch {
            continue
        }
        const days = Math.floor(
            (Date.parse(peer.validTo) - ctx.now().getTime()) / DAY_MS,
        )
        const evidence = {
            host: url.hostname,
            validTo: peer.validTo,
            days,
            hostnameOk: peer.hostnameOk,
            authorized: peer.authorized,
        }
        if (days < 21)
            out.push(
                finding(
                    'expiry',
                    url.hostname,
                    days < 7 ? 'high' : 'medium',
                    days < 0 ?
                        `The certificate of ${url.hostname} has expired`
                    :   `The certificate of ${url.hostname} expires in ${plural(days, 'day')}`,
                    `It is valid until ${peer.validTo}.`,
                    evidence,
                ),
            )
        if (!peer.hostnameOk)
            out.push(
                finding(
                    'hostname',
                    url.hostname,
                    'high',
                    `The certificate served for ${url.hostname} is for another name`,
                    'Browsers will refuse the connection.',
                    evidence,
                ),
            )
        else if (!peer.authorized && !/expired/i.test(peer.authError ?? ''))
            out.push(
                finding(
                    'chain',
                    url.hostname,
                    'high',
                    `The certificate of ${url.hostname} is not trusted`,
                    peer.authError
                        ?? 'The chain of certificates is incomplete.',
                    evidence,
                ),
            )
    }
    return out
}

export const tls = prodDetector(
    'prod/tls',
    'The certificate is valid and not about to expire',
    checkTls,
    { slow: true },
)
