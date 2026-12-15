const SECRET_PATTERNS: RegExp[] = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    /\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)(?!\*\*\*)("[^"\n]+"|'[^'\n]+'|[^\s"']+)/gi,
]

export const REDACTED = '[redacted]'

export function redact(text: string): string {
    let out = text
    for (const [index, pattern] of SECRET_PATTERNS.entries()) {
        out = out.replace(pattern, (...match) => {
            if (index === SECRET_PATTERNS.length - 1)
                return `${match[1]}${REDACTED}`
            if (index === 7) return `${match[1]} ${REDACTED}`
            return REDACTED
        })
    }
    return out
}
