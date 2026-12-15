import type { Db } from '../core/db.ts'
import { listAttempts } from '../core/attempts.ts'
import type { Finding } from '../core/finding.ts'

export function findingLink(
    baseUrl: string | null,
    findingId: string,
): string | null {
    return baseUrl ? `${baseUrl}/#/f/${findingId}` : null
}

function firstLine(text: string, max = 140): string {
    const line = text.split('\n').find((l) => l.trim() !== '') ?? ''
    return line.length > max ? `${line.slice(0, max - 1)}…` : line.trim()
}

// The proof is what code measured: the last attempt's proofs, else the detector's own words.
export function proofLine(db: Db, finding: Finding): string {
    const attempt = listAttempts(db, finding.id).at(-1)
    if (attempt && attempt.proofs.length > 0) {
        const passed = attempt.proofs.filter((p) => p.ok).length
        return `${passed}/${attempt.proofs.length} proofs passed`
    }
    return firstLine(finding.detail) || finding.severity
}
