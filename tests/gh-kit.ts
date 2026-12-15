import { type Ctx, type ExecResult, realCtx } from '../src/core/ctx.ts'
import type { App } from '../src/core/registry.ts'
import type { Repo } from './kit.ts'

export type RunSpec = {
    id: number
    path?: string
    name?: string
    workflowId?: number
    sha?: string
    event?: string
    status?: string
    conclusion?: string | null
    attempt?: number
    createdAt: string
    updatedAt?: string
    title?: string
}

export function apiRun(spec: RunSpec) {
    const path = spec.path ?? '.github/workflows/ci.yml'
    return {
        id: spec.id,
        name: spec.name ?? 'CI',
        workflow_id: spec.workflowId ?? 1,
        path,
        head_sha: spec.sha ?? `sha${spec.id}`,
        head_branch: 'main',
        event: spec.event ?? 'push',
        status: spec.status ?? 'completed',
        conclusion: spec.conclusion === undefined ? 'success' : spec.conclusion,
        run_attempt: spec.attempt ?? 1,
        html_url: `https://github.com/o/r/actions/runs/${spec.id}`,
        display_title: spec.title ?? `commit ${spec.id}`,
        created_at: spec.createdAt,
        updated_at: spec.updatedAt ?? spec.createdAt,
    }
}

export type GhWorld = {
    repo?: string
    runs?: ReturnType<typeof apiRun>[]
    jobs?: Record<
        number,
        {
            id: number
            name: string
            conclusion: string
            steps?: { name: string; conclusion: string }[]
        }[]
    >
    logs?: Record<number, string>
    annotations?: Record<number, { message: string }[]>
    pulls?: unknown[]
    checks?: Record<
        string,
        { name: string; status: string; conclusion: string | null }[]
    >
    info?: Record<string, unknown>
    pullDetail?: Record<number, Record<string, unknown>>
    pullFiles?: Record<number, unknown[]>
    pullCommits?: Record<number, unknown[]>
    contents?: Record<string, string>
    fail?: ExecResult | Error
}

export type GhCtx = Ctx & { ghCalls: string[][] }

function ok(value: unknown): ExecResult {
    return {
        code: 0,
        stdout: typeof value === 'string' ? value : JSON.stringify(value),
        stderr: '',
        timedOut: false,
    }
}

export function ghCtx(now: string, world: GhWorld = {}): GhCtx {
    const real = realCtx({ quiet: true })
    const repo = world.repo ?? 'o/r'
    const ghCalls: string[][] = []
    return {
        ...real,
        ghCalls,
        now: () => new Date(now),
        async exec(cmd, args, opts) {
            if (cmd !== 'gh') return real.exec(cmd, args, opts)
            ghCalls.push([...args])
            if (args.includes('--jq')) return ok('')
            if (world.fail instanceof Error) throw world.fail
            if (world.fail) return world.fail
            if (args[0] === 'run' && args[1] === 'view')
                return ok(world.logs?.[Number(args[2])] ?? '')
            const url =
                args.find((arg) => arg.startsWith('repos/')) ?? args[1] ?? ''
            if (url === `repos/${repo}`)
                return ok(world.info ?? { private: true })
            const prefix = `repos/${repo}/`
            if (!url.startsWith(prefix))
                throw new Error(`gh fixture: unexpected call ${args.join(' ')}`)
            const path = url.slice(prefix.length)
            if (path.startsWith('actions/runs?'))
                return ok({ workflow_runs: world.runs ?? [] })
            let m = /^actions\/runs\/(\d+)\/jobs/.exec(path)
            if (m) return ok({ jobs: world.jobs?.[Number(m[1])] ?? [] })
            m = /^check-runs\/(\d+)\/annotations/.exec(path)
            if (m) return ok(world.annotations?.[Number(m[1])] ?? [])
            if (path.startsWith('pulls?')) return ok(world.pulls ?? [])
            m = /^pulls\/(\d+)$/.exec(path)
            if (m) {
                const n = Number(m[1])
                const listed = (world.pulls ?? []).find(
                    (p) => (p as { number: number }).number === n,
                ) as { head?: { sha: string; ref?: string }; draft?: boolean }
                return ok({
                    state: 'open',
                    merged: false,
                    draft: listed?.draft ?? false,
                    mergeable: true,
                    head: {
                        sha: listed?.head?.sha ?? `h${n}`,
                        ref: listed?.head?.ref ?? `bot/update-${n}`,
                    },
                    base: { sha: 'basesha', ref: 'main' },
                    ...world.pullDetail?.[n],
                })
            }
            m = /^pulls\/(\d+)\/files/.exec(path)
            if (m) return ok(world.pullFiles?.[Number(m[1])] ?? [])
            m = /^pulls\/(\d+)\/commits/.exec(path)
            if (m) return ok(world.pullCommits?.[Number(m[1])] ?? [])
            m = /^contents\/([^?]+)\?ref=(.+)$/.exec(path)
            if (m) {
                const key = `${decodeURIComponent(m[2] as string)}:${m[1]}`
                const text = world.contents?.[key]
                if (text !== undefined) return ok(text)
                return {
                    code: 1,
                    stdout: '',
                    stderr: 'gh: Not Found (HTTP 404)',
                    timedOut: false,
                }
            }
            m = /^commits\/([^/]+)\/check-runs/.exec(path)
            if (m)
                return ok({ check_runs: world.checks?.[m[1] as string] ?? [] })
            if (path === '') return ok(world.info ?? { private: true })
            throw new Error(`gh fixture: unexpected call ${args.join(' ')}`)
        },
    }
}

export function failedLog(job: string, step: string, lines: string[]): string {
    return lines
        .map((line) => `${job}\t${step}\t2026-01-01T00:00:00.0000000Z ${line}`)
        .join('\n')
}

export function githubRepoFixture(
    repo: Repo,
    remote = 'git@github.com:o/r.git',
): void {
    try {
        repo.git('remote', 'add', 'origin', remote)
    } catch {
        repo.git('remote', 'set-url', 'origin', remote)
    }
}

export function appOf(repo: Repo, over: Partial<App> = {}): App {
    return {
        id: 'app',
        name: 'app',
        path: repo.path,
        remote: 'o/r',
        defaultBranch: 'main',
        stacks: [],
        tier: 'side',
        policy: {},
        paused: false,
        addedAt: '2026-01-01T00:00:00.000Z',
        ...over,
    }
}
