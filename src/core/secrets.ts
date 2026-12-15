export const REDACTED = '[redacted]'

type Shape = { label: string; pattern: RegExp }

export const SECRET_SHAPES: readonly Shape[] = [
    { label: 'an AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
    {
        label: 'a private key',
        pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    },
    { label: 'a GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { label: 'a GitHub token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
    { label: 'a Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
    { label: 'an Anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
    { label: 'a Stripe live key', pattern: /\bsk_live_[0-9a-zA-Z]{16,}/ },
    { label: 'an API key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
    { label: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
]

const HARD_CODED =
    /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*['"][A-Za-z0-9/+_=-]{16,}['"]/i

const PRIVATE_KEY_BLOCK =
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi
const ASSIGNMENT =
    /\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)(?!\*\*\*)("[^"\n]+"|'[^'\n]+'|[^\s"']+)/gi

const everywhere = (pattern: RegExp): RegExp =>
    new RegExp(pattern.source, pattern.flags.replace('g', '') + 'g')

export function findSecret(text: string): string | null {
    for (const { label, pattern } of SECRET_SHAPES)
        if (pattern.test(text)) return label
    return HARD_CODED.test(text) ? 'a hard-coded credential' : null
}

export function redact(text: string): string {
    let out = text.replace(PRIVATE_KEY_BLOCK, REDACTED)
    for (const { pattern } of SECRET_SHAPES)
        out = out.replace(everywhere(pattern), REDACTED)
    return out
        .replace(JWT, REDACTED)
        .replace(AUTH_HEADER, (_all, scheme: string) => `${scheme} ${REDACTED}`)
        .replace(ASSIGNMENT, (_all, name: string) => `${name}${REDACTED}`)
}

const SECRET_NAMES = [
    '.env',
    '.env.*',
    '*.pem',
    '*.key',
    'id_rsa*',
    'id_ed25519*',
    '*.p12',
    '*.keystore',
    'credentials.json',
    'service-account*.json',
]

const SECRET_NAME_GLOBS = [
    ...SECRET_NAMES.flatMap((name) => [name, `**/${name}`]),
    '**/secrets/**',
]

const SECRET_OK = /\.env\.(example|sample|template)$/

export function isSecretFile(path: string): boolean {
    return (
        !SECRET_OK.test(path)
        && SECRET_NAME_GLOBS.some((glob) => new Bun.Glob(glob).match(path))
    )
}
