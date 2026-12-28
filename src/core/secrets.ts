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
    { label: 'a Stripe live key', pattern: /\b[rs]k_live_[0-9a-zA-Z]{16,}/ },
    { label: 'a Stripe webhook secret', pattern: /\bwhsec_[0-9a-zA-Z]{16,}/ },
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

const NAMED =
    /(?<![A-Za-z0-9])([\w$.-]*?(?:(pass(?:word|wd|phrase|code)?|pwd|secret)|token|key))(?:[_-]?(?:value|default|\d+))?["'`\]]*\s*(?::\s*[\w<>| ]+?\s*=|:=|=>|\?\?|\|\||[:=])\s*/gi
const QUOTED = /^(["'`])((?:\\.|(?!\1).)*)\1/
const PLAIN_FILE = /\.(?:ya?ml|ini|conf|cfg|properties|env)$|(?:^|\/)\.env/i
const PLAIN = /^([^\s"'`#]+)\s*(?:#.*)?$/
const NOT_WRITTEN =
    /\s|\$\{|\$\(|\{\{|^\$|^<.*>$|^(?:https?:|[./#@~])|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^([^A-Za-z0-9]|x)+$|^(.)\2+$|change[-_]?me|placeholder|example|\byour[-_]/i
const A_NAME = /pass(?:word|wd|phrase|code)|secret|token|key/i

function looksWritten(value: string, assigned: boolean, pass: boolean) {
    if (NOT_WRITTEN.test(value)) return false
    const mixed = /\d/.test(value) && /[a-z]/i.test(value)
    if (!pass)
        return (
            value.length >= 16 && mixed && !/^[a-z]+(?:[-_.:]\w+)+$/.test(value)
        )
    if (value.length < 6) return false
    if (/\d/.test(value) || /[^\p{L}\p{N}_.-]/u.test(value)) return true
    return assigned && !A_NAME.test(value)
}

export function writtenSecret(line: string, path = ''): string | null {
    if (/^\s*(?:export\s+)?(?:declare\s+)?type\s/.test(line)) return null
    for (const match of line.matchAll(NAMED)) {
        const rest = line.slice(match.index + match[0].length)
        const value =
            QUOTED.exec(rest)?.[2]
            ?? (PLAIN_FILE.test(path) ? PLAIN.exec(rest)?.[1] : undefined)
        const pass = match[2] !== undefined
        const assigned = !/:\s*$/.test(match[0])
        if (value !== undefined && looksWritten(value, assigned, pass))
            return pass ?
                    'a password written in the code'
                :   'a key written in the code'
    }
    return null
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
    '.dev.vars',
    '.dev.vars.*',
    '.npmrc',
    '.netrc',
    '.pypirc',
    'secrets.{yml,yaml,json,toml}',
    '*.sqlite',
    '*.sqlite3',
]

const SECRET_NAME_GLOBS = [
    ...SECRET_NAMES.flatMap((name) => [name, `**/${name}`]),
    '**/secrets/**',
]

const SECRET_OK = /\.env\.(example|sample|template)$/

export function isSecretFile(path: string): boolean {
    const name = path.toLowerCase()
    return (
        !SECRET_OK.test(name)
        && SECRET_NAME_GLOBS.some((glob) => new Bun.Glob(glob).match(name))
    )
}
