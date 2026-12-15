import { type Input, finding, label, prodDetector } from './common.ts'
import { type Reply, request, text } from './net.ts'
import { snapshotOf } from './snapshot.ts'
import { assetsIn } from './assets.ts'
import pkg from '../../../package.json' with { type: 'json' }

const HTML = /<\s*(?:!doctype|html|head|body)\b/i

const SECRETS: [string, RegExp][] = [
    ['an AWS access key', /AKIA[0-9A-Z]{16}/],
    ['a Stripe live key', /sk_live_[0-9a-zA-Z]{16,}/],
    ['a private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
    ['a GitHub token', /gh[pousr]_[A-Za-z0-9]{30,}/],
    ['a Slack token', /xox[baprs]-[A-Za-z0-9-]{10,}/],
    ['an Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
    ['an OpenAI key', /sk-(?:proj-)?[A-Za-z0-9]{32,}/],
]

type Probe = {
    kind: string
    path: string
    what: string
    judge(reply: Reply): string | null
}

const PROBES: Probe[] = [
    {
        kind: 'env-file',
        path: '/.env',
        what: 'its secrets file (.env)',
        judge(reply) {
            const body = text(reply)
            if (HTML.test(body.slice(0, 2000))) return null
            const lines = body.match(/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S/gm)
            return lines && lines.length > 0 ?
                    `${lines.length} lines look like KEY=value`
                :   null
        },
    },
    {
        kind: 'git-config',
        path: '/.git/config',
        what: 'its git settings (.git/config)',
        judge(reply) {
            const body = text(reply)
            if (HTML.test(body.slice(0, 2000))) return null
            return (
                    /\[core\]/.test(body)
                        && /repositoryformatversion|\[remote /.test(body)
                ) ?
                    'it holds a git configuration'
                :   null
        },
    },
    {
        kind: 'ds-store',
        path: '/.DS_Store',
        what: 'a macOS folder listing (.DS_Store)',
        judge(reply) {
            const head = new TextDecoder('latin1').decode(
                reply.bytes.subarray(0, 8),
            )
            return head.slice(4, 8) === 'Bud1' ? 'it is a folder listing' : null
        },
    },
]

export async function checkExposed(input: Input) {
    const snap = await snapshotOf(input.ctx, input.app, input.config)
    const out = []
    for (const origin of input.config.urls) {
        const host = new URL(origin).hostname
        const options = { version: pkg.version, configuredHost: host }
        for (const probe of PROBES) {
            const reply = await request(
                input.ctx,
                `${origin}${probe.path}`,
                options,
            )
            if (reply.failure || reply.status !== 200) continue
            const why = probe.judge(reply)
            if (!why) continue
            out.push(
                finding(
                    probe.kind,
                    `${origin}${probe.path}`,
                    'high',
                    `${label(origin)} publishes ${probe.what}`,
                    `Anyone can download ${origin}${probe.path}: ${why}.`,
                    { url: `${origin}${probe.path}`, why },
                ),
            )
        }
        const home = snap.pages.find((p) => p.origin === origin)
        if (!home || home.reply.failure) continue
        const bundle = assetsIn(text(home.reply), home.reply.finalUrl).find(
            (a) =>
                a.tag === 'script'
                && a.url.origin === new URL(home.reply.finalUrl).origin,
        )
        if (!bundle) continue
        const mapUrl = `${bundle.url.origin}${bundle.url.pathname}.map`
        const reply = await request(input.ctx, mapUrl, options)
        if (reply.failure || reply.status !== 200) continue
        const body = text(reply)
        if (HTML.test(body.slice(0, 2000)) || !/"mappings"/.test(body)) continue
        const found = SECRETS.find(([, pattern]) => pattern.test(body))
        if (!found) continue
        out.push(
            finding(
                'source-map-secret',
                mapUrl,
                'high',
                `The source map of ${label(origin)} contains ${found[0]}`,
                `Anyone can read ${mapUrl}, which holds ${found[0]}.`,
                { url: mapUrl, secret: found[0] },
            ),
        )
    }
    return out
}

export const exposed = prodDetector(
    'prod/exposed',
    'No secrets file or source map is published',
    checkExposed,
    { slow: true },
)
