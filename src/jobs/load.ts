import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { ConfigError } from '../core/errors.ts'
import type { App } from '../core/registry.ts'
import { parseJob, sha256 } from './parse.ts'
import { trustedHash } from './store.ts'
import type { Job } from './types.ts'

export const REPO_JOBS_DIR = '.maintain/jobs'

export type LoadedJob = {
    job: Job
    appIds: string[]
    trust: 'owner' | 'trusted' | 'untrusted' | 'changed'
}

export type LoadError = { file: string; message: string }

export type Loaded = { jobs: LoadedJob[]; errors: LoadError[] }

async function listToml(ctx: Ctx, dir: string): Promise<string[]> {
    try {
        return await ctx.glob('*.toml', dir)
    } catch {
        return []
    }
}

export function jobsDir(configDir: string): string {
    return join(configDir, 'jobs')
}

async function read(
    ctx: Ctx,
    file: string,
    source: 'global' | 'repo',
): Promise<Job> {
    const text = await ctx.readFile(file)
    if (text === null) throw new ConfigError(`${file}: cannot read the file`)
    const job = parseJob({ file, text, source })
    if (job.kind !== 'agent') return job
    const prompt = await ctx.readFile(join(job.dir, job.prompt))
    if (prompt === null)
        throw new ConfigError(
            `${file}: the prompt file ${job.prompt} is not beside the job file`,
        )
    return { ...job, hash: sha256(`${text}\0${prompt}`) }
}

function matches(job: Job, app: App): boolean {
    if (job.source === 'repo') return true
    if (job.apps)
        return job.apps.some(
            (name) =>
                name.toLowerCase() === app.id.toLowerCase()
                || name.toLowerCase() === app.name.toLowerCase(),
        )
    return job.tier === app.tier
}

export async function loadJobs(
    ctx: Ctx,
    db: Db,
    configDir: string,
    apps: App[],
): Promise<Loaded> {
    const jobs: LoadedJob[] = []
    const errors: LoadError[] = []
    const names = new Set<string>()
    const fail = (file: string, error: unknown): void => {
        errors.push({
            file,
            message: error instanceof Error ? error.message : String(error),
        })
    }
    const dir = jobsDir(configDir)
    for (const name of await listToml(ctx, dir)) {
        const file = join(dir, name)
        try {
            const job = await read(ctx, file, 'global')
            if (names.has(job.name))
                throw new ConfigError(
                    `${file}: two jobs are called ${job.name}`,
                )
            names.add(job.name)
            const appIds = apps
                .filter((app) => matches(job, app))
                .map((a) => a.id)
            jobs.push({ job, appIds, trust: 'owner' })
        } catch (error) {
            fail(file, error)
        }
    }
    for (const app of apps) {
        const repoDir = join(app.path, REPO_JOBS_DIR)
        for (const name of await listToml(ctx, repoDir)) {
            const file = join(repoDir, name)
            try {
                const job = await read(ctx, file, 'repo')
                if (names.has(job.name))
                    throw new ConfigError(
                        `${file}: ${job.name} is already the name of a job of yours`,
                    )
                const known = trustedHash(db, app.id, job.name)
                const state =
                    known === null ? 'untrusted'
                    : known === job.hash ? 'trusted'
                    : 'changed'
                jobs.push({ job, appIds: [app.id], trust: state })
            } catch (error) {
                fail(file, error)
            }
        }
    }
    return { jobs, errors }
}

export function jobByName(
    loaded: Loaded,
    name: string,
    appId?: string,
): LoadedJob | null {
    return (
        loaded.jobs.find(
            (entry) =>
                entry.job.name === name
                && (!appId || entry.appIds.includes(appId)),
        ) ?? null
    )
}
