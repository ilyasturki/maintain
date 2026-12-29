import { type Input, finding, label, plural, prodDetector } from './common.ts'
import { type Reply, request, text } from './net.ts'
import { keyOf, snapshotOf } from './snapshot.ts'
import pkg from '../../../package.json' with { type: 'json' }

export const MAX_ASSETS = 60

type Tag = 'script' | 'stylesheet' | 'image' | 'font'
type Asset = { url: URL; tag: Tag }

const TAG = /<(script|link|img)\b([^>]*)>/gi
const ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g

function decode(value: string): string {
    return value
        .replaceAll('&amp;', '&')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
}

function attrs(raw: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const m of raw.matchAll(ATTR))
        out[(m[1] as string).toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '')
    return out
}

export function assetsIn(html: string, base: string): Asset[] {
    const out: Asset[] = []
    for (const m of html.matchAll(TAG)) {
        const kind = (m[1] as string).toLowerCase()
        const a = attrs(m[2] as string)
        let ref: string | undefined
        let tag: Tag | null = null
        if (kind === 'script') [ref, tag] = [a.src, 'script']
        else if (kind === 'img') [ref, tag] = [a.src, 'image']
        else {
            const rel = (a.rel ?? '').toLowerCase()
            const as = (a.as ?? '').toLowerCase()
            ref = a.href
            if (rel.includes('stylesheet')) tag = 'stylesheet'
            else if (/icon/.test(rel)) tag = 'image'
            else if (/preload|modulepreload/.test(rel)) {
                if (as === 'font') tag = 'font'
                else if (as === 'image') tag = 'image'
                else if (as === 'style') tag = 'stylesheet'
                else if (as === 'script' || rel.includes('modulepreload'))
                    tag = 'script'
            }
        }
        if (!ref || !tag || /^(?:data|blob|javascript):/i.test(ref)) continue
        try {
            out.push({ url: new URL(ref, base), tag })
        } catch {
            continue
        }
    }
    return out
}

const FITS: Record<Tag, RegExp> = {
    script: /javascript|ecmascript/,
    stylesheet: /text\/css/,
    image: /^image\//,
    font: /^font\/|font|octet-stream/,
}

const NAME: Record<Tag, string> = {
    script: 'a script',
    stylesheet: 'a stylesheet',
    image: 'an image',
    font: 'a font',
}

export function problemOf(tag: Tag, reply: Reply): string | null {
    if (reply.failure) return reply.failure.text.replace(/^it /, '')
    if (reply.status !== 200) return `answers ${reply.status}`
    const type = reply.contentType
    if (type && !FITS[tag].test(type))
        return `is served as ${type.split(';')[0]}`
    return null
}

async function probe(input: Input, asset: Asset, host: string): Promise<Reply> {
    const options = { version: pkg.version, configuredHost: host }
    const head = await request(input.ctx, asset.url.href, {
        ...options,
        method: 'HEAD',
    })
    if ([403, 405, 501].includes(head.status ?? 0))
        return request(input.ctx, asset.url.href, { ...options, body: false })
    return head
}

export async function checkAssets(input: Input) {
    if (input.config.fromPage) return []
    const snap = await snapshotOf(input.ctx, input.app, input.config)
    const seen = new Set<string>()
    const out = []
    let budget = MAX_ASSETS
    for (const page of snap.pages) {
        const reply = page.reply
        if (reply.failure || reply.status !== 200) continue
        if (!/html/.test(reply.contentType ?? 'html')) continue
        const base = new URL(reply.finalUrl)
        const failing: {
            url: string
            tag: Tag
            problem: string
            status: number | null
            contentType: string | null
        }[] = []
        let checked = 0
        for (const asset of assetsIn(text(reply), reply.finalUrl)) {
            if (asset.url.origin !== base.origin) continue
            asset.url.hash = ''
            if (seen.has(asset.url.href)) continue
            if (budget-- <= 0) break
            seen.add(asset.url.href)
            checked++
            const got = await probe(input, asset, page.host)
            const problem = problemOf(asset.tag, got)
            if (problem)
                failing.push({
                    url: asset.url.href,
                    tag: asset.tag,
                    problem,
                    status: got.status,
                    contentType: got.contentType,
                })
        }
        if (failing.length === 0) continue
        const first = failing[0] as (typeof failing)[number]
        const name = label(page.origin, page.path)
        out.push(
            finding(
                'failing-files',
                keyOf(page.origin, page.path),
                (
                    failing.some(
                        (f) => f.tag === 'script' || f.tag === 'stylesheet',
                    )
                ) ?
                    'high'
                :   'medium',
                `${plural(failing.length, 'file')} on ${name} do${failing.length === 1 ? 'es' : ''} not load: ${NAME[first.tag]} ${first.problem}`,
                failing
                    .slice(0, 5)
                    .map((f) => `${f.url}: ${f.problem}`)
                    .join('\n'),
                { page: keyOf(page.origin, page.path), checked, failing },
            ),
        )
    }
    return out
}

export const assets = prodDetector(
    'prod/assets',
    'Scripts, styles, images and fonts of each page load',
    checkAssets,
    { slow: true },
)
