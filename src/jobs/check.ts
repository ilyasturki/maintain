import type { Ctx } from '../core/ctx.ts'
import type { Json, Severity } from '../core/types.ts'
import { SEVERITIES } from '../core/types.ts'
import { redact } from '../detectors/ci/redact.ts'
import {
    type CheckJob,
    MAX_FINDINGS_PER_RUN,
    MAX_OUTPUT_BYTES,
} from './types.ts'

export type CheckFinding = {
    subject: string
    title: string
    severity: Severity
    detail: string
    evidence: Json
}

export type CheckOutcome =
    | { status: 'green' }
    | {
          status: 'findings'
          findings: CheckFinding[]
          dropped: number
          overflow: string[]
      }
    | { status: 'broken'; reason: string }

const MAX_TEXT = 4000
const MAX_EVIDENCE = 8000
const MAX_REASON = 300

function oneLine(text: string): string {
    return redact(text).replace(/\s+/g, ' ').trim().slice(0, MAX_REASON)
}

function clip(value: unknown, max: number): string | null {
    return typeof value === 'string' && value.trim() !== '' ?
            redact(value).trim().slice(0, max)
        :   null
}

function evidenceOf(value: unknown): Json {
    if (value === undefined) return null
    const clean = redact(JSON.stringify(value) ?? 'null')
    if (clean.length > MAX_EVIDENCE)
        return `${clean.slice(0, MAX_EVIDENCE)} [cut]`
    try {
        return JSON.parse(clean) as Json
    } catch {
        return clean
    }
}

export function parseOutput(stdout: string): CheckOutcome {
    if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES)
        return {
            status: 'broken',
            reason: `it printed more than ${MAX_OUTPUT_BYTES / 1_000_000} MB`,
        }
    let data: unknown
    try {
        data = JSON.parse(stdout)
    } catch {
        return {
            status: 'broken',
            reason: `it exited with 1 but did not print a JSON list of findings (it printed: ${oneLine(stdout) || 'nothing'})`,
        }
    }
    if (!Array.isArray(data))
        return {
            status: 'broken',
            reason: 'it exited with 1 but its output is not a JSON list',
        }
    if (data.length === 0)
        return {
            status: 'broken',
            reason: 'it exited with 1 but printed an empty list: exit 0 means no findings',
        }
    const seen = new Set<string>()
    const findings: CheckFinding[] = []
    let dropped = 0
    for (const [index, entry] of data.entries()) {
        const o =
            entry && typeof entry === 'object' && !Array.isArray(entry) ?
                (entry as Record<string, unknown>)
            :   null
        const subject = clip(o?.subject, 200)
        const title = clip(o?.title, 200)
        const severity = o?.severity
        if (!o || !subject || !title)
            return {
                status: 'broken',
                reason: `finding ${index + 1} has no subject or no title`,
            }
        if (!SEVERITIES.includes(severity as Severity))
            return {
                status: 'broken',
                reason: `finding ${index + 1} has the severity ${oneLine(String(severity))}: use ${SEVERITIES.join(', ')}`,
            }
        if (o.detail !== undefined && typeof o.detail !== 'string')
            return {
                status: 'broken',
                reason: `finding ${index + 1} has a detail that is not text`,
            }
        const evidence = evidenceOf(o.evidence)
        if (seen.has(subject)) {
            dropped++
            continue
        }
        seen.add(subject)
        findings.push({
            subject,
            title,
            severity: severity as Severity,
            detail: clip(o.detail, MAX_TEXT) ?? '',
            evidence,
        })
    }
    const ranked = findings
        .map((finding, index) => ({ finding, index }))
        .toSorted(
            (a, b) =>
                SEVERITIES.indexOf(a.finding.severity)
                    - SEVERITIES.indexOf(b.finding.severity)
                || a.index - b.index,
        )
        .map(({ finding }) => finding)
    if (ranked.length > MAX_FINDINGS_PER_RUN)
        dropped += ranked.length - MAX_FINDINGS_PER_RUN
    return {
        status: 'findings',
        findings: ranked.slice(0, MAX_FINDINGS_PER_RUN),
        dropped,
        overflow: ranked.slice(MAX_FINDINGS_PER_RUN).map((f) => f.subject),
    }
}

export function describeExit(
    code: number | null,
    stderr: string,
    timedOut: boolean,
    timeoutMs: number,
): string {
    if (timedOut)
        return `it ran longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped`
    const detail = oneLine(stderr)
    const tail = detail ? ` (${detail})` : ''
    if (code === null) return `it was killed before it finished${tail}`
    return `it exited with code ${code}, which is neither 0 (no findings) nor 1 (findings)${tail}`
}

export async function execCheck(
    ctx: Ctx,
    job: CheckJob,
    argv: string[],
    options: { cwd: string; env: Record<string, string> },
): Promise<CheckOutcome> {
    const [cmd, ...args] = argv
    let result
    try {
        result = await ctx.exec(cmd as string, args, {
            cwd: options.cwd,
            env: options.env,
            timeoutMs: job.timeoutMs,
            group: true,
        })
    } catch (error) {
        return {
            status: 'broken',
            reason: `it could not start: ${oneLine(error instanceof Error ? error.message : String(error))}`,
        }
    }
    if (result.timedOut || (result.code !== 0 && result.code !== 1))
        return {
            status: 'broken',
            reason: describeExit(
                result.code,
                result.stderr,
                result.timedOut,
                job.timeoutMs,
            ),
        }
    if (result.code === 0) return { status: 'green' }
    return parseOutput(result.stdout)
}
