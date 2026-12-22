import type { Db } from '../core/db.ts'
import { listAttempts } from '../core/attempts.ts'
import { missingTool } from '../core/scan.ts'
import type { Finding } from '../core/finding.ts'

export function findingLink(
    baseUrl: string | null,
    findingId: string,
): string | null {
    return baseUrl ? `${baseUrl}/#/changes/${findingId}` : null
}

export function appLink(baseUrl: string | null, appId: string): string | null {
    return baseUrl ? `${baseUrl}/#/apps/${appId}` : null
}

const ADVISORY_ID =
    /\b(?:GHSA(?:-[a-z0-9]{4}){3}|CVE-\d{4}-\d+|OSV-\d{4}-\d+|PYSEC-\d{4}-\d+|RUSTSEC-\d{4}-\d+|GO-\d{4}-\d+)\b/gi

export function plain(text: string): string {
    return text
        .replace(ADVISORY_ID, '')
        .replace(/\(\s*[,;]?\s*\)|\[\s*\]/g, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([,.;:])/g, '$1')
        .replace(/^[\s:,\-–—]+|[\s:,\-–—]+$/g, '')
}

function firstLine(text: string, max = 140): string {
    const line = text.split('\n').find((l) => l.trim() !== '') ?? ''
    return line.length > max ? `${line.slice(0, max - 1)}…` : line.trim()
}

export function proofLine(db: Db, finding: Finding): string {
    const attempt = listAttempts(db, finding.id).at(-1)
    if (attempt && attempt.proofs.length > 0) {
        const passed = attempt.proofs.filter((p) => p.ok).length
        return passed === attempt.proofs.length ?
                'every check passed'
            :   `${passed} of ${attempt.proofs.length} checks passed`
    }
    return plain(firstLine(finding.detail)) || finding.severity
}

export function plainReason(error: string | null): string {
    const line = (error ?? 'unknown error').split('\n')[0] ?? ''
    if (/not logged in|gh auth login|Bad credentials|HTTP 401/i.test(line))
        return 'gh is not logged in'
    const tool = missingTool(line)
    if (tool) return `${tool} is not installed`
    return line.replace(/^[\w/.-]+ on [\w./-]+: /, '').slice(0, 100)
}
