import { join } from 'node:path'
import type { Ctx } from './ctx.ts'
import { keepInside } from './inside.ts'

// Homepage fields often point at the code or the package, not at the running app.
const NOT_THE_APP =
    /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|npmjs\.com)$/i

function webAddress(given: unknown): string | null {
    if (typeof given !== 'string') return null
    const text = given.trim()
    if (!text || /[\s*]/.test(text)) return null
    const url = URL.parse(/^https?:\/\//i.test(text) ? text : `https://${text}`)
    if (!url || url.username || !url.hostname.includes('.')) return null
    return NOT_THE_APP.test(url.hostname) ? null : url.origin
}

export async function guessUrl(
    ctx: Ctx,
    root: string,
    homepage?: string | null,
): Promise<string | null> {
    const read = (file: string) =>
        keepInside(ctx, root).readFile(join(root, file))
    const given = webAddress(homepage)
    if (given) return given
    for (const file of [
        'CNAME',
        'public/CNAME',
        'static/CNAME',
        'docs/CNAME',
    ]) {
        const found = webAddress((await read(file))?.split('\n')[0])
        if (found) return found
    }
    const wrangler =
        (await read('wrangler.toml'))
        ?? (await read('wrangler.jsonc'))
        ?? (await read('wrangler.json'))
    const route =
        wrangler
        && /pattern"?\s*[=:]\s*"([^"/*]+)[^"]*"[^}\n]*custom_domain"?\s*[=:]\s*true/.exec(
            wrangler,
        )?.[1]
    const routed = webAddress(route)
    if (routed) return routed
    const fly = /^app\s*=\s*["']([a-z0-9-]+)["']/m.exec(
        (await read('fly.toml')) ?? '',
    )?.[1]
    if (fly) return `https://${fly}.fly.dev`
    try {
        const manifest = JSON.parse((await read('package.json')) ?? '{}') as {
            homepage?: unknown
        }
        return webAddress(manifest.homepage)
    } catch {
        return null
    }
}
