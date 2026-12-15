import type { Db } from './db.ts'
import type { How, Outcome } from './types.ts'

export type Proof = {
    name: string
    ok: boolean
    detail: string
    durationMs: number
}

export type DiffSummary = {
    files: { path: string; added: number; removed: number }[]
    total: { added: number; removed: number }
}

export type Attempt = {
    id: number
    findingId: string
    n: number
    startedAt: string
    finishedAt: string | null
    outcome: Outcome | null
    how: How
    baseSha: string | null
    headSha: string | null
    branch: string | null
    prUrl: string | null
    costUsd: number | null
    agentSession: string | null
    proofs: Proof[]
    diff: DiffSummary | null
    error: string | null
}

type Row = Omit<Attempt, 'proofs' | 'diff'> & {
    proofs: string
    diff: string | null
}

const ROW = `id, finding_id AS findingId, n, started_at AS startedAt,
    finished_at AS finishedAt, outcome, how, base_sha AS baseSha,
    head_sha AS headSha, branch, pr_url AS prUrl, cost_usd AS costUsd,
    agent_session AS agentSession, proofs, diff, error`

export function listAttempts(db: Db, findingId: string): Attempt[] {
    return db
        .query<Row, [string]>(
            `SELECT ${ROW} FROM attempts WHERE finding_id = ? ORDER BY n`,
        )
        .all(findingId)
        .map((row) => ({
            ...row,
            proofs: JSON.parse(row.proofs) as Proof[],
            diff:
                row.diff === null ?
                    null
                :   (JSON.parse(row.diff) as DiffSummary),
        }))
}

export type NewAttempt = Pick<Attempt, 'findingId' | 'how' | 'startedAt'>
    & Partial<Omit<Attempt, 'id' | 'findingId' | 'how' | 'startedAt' | 'n'>> & {
        n?: number
    }

export function insertAttempt(db: Db, input: NewAttempt): number {
    const n =
        input.n
        ?? db
            .query<{ n: number }, [string]>(
                'SELECT COALESCE(MAX(n), 0) + 1 AS n FROM attempts WHERE finding_id = ?',
            )
            .get(input.findingId)?.n
        ?? 1
    db.query(
        `INSERT INTO attempts (finding_id, n, started_at, finished_at, outcome, how, base_sha, head_sha, branch, pr_url, cost_usd, agent_session, proofs, diff, error)
         VALUES ($findingId, $n, $startedAt, $finishedAt, $outcome, $how, $baseSha, $headSha, $branch, $prUrl, $costUsd, $agentSession, $proofs, $diff, $error)`,
    ).run({
        findingId: input.findingId,
        n,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt ?? null,
        outcome: input.outcome ?? null,
        how: input.how,
        baseSha: input.baseSha ?? null,
        headSha: input.headSha ?? null,
        branch: input.branch ?? null,
        prUrl: input.prUrl ?? null,
        costUsd: input.costUsd ?? null,
        agentSession: input.agentSession ?? null,
        proofs: JSON.stringify(input.proofs ?? []),
        diff: input.diff ? JSON.stringify(input.diff) : null,
        error: input.error ?? null,
    })
    return n
}
