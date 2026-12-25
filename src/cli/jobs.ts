import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from '../core/disk.ts'
import { lendCopy } from '../core/copies.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { listApps, requireApp } from '../core/registry.ts'
import type { FixEnv } from '../fix/env.ts'
import { type JobPlan, planJobs } from '../jobs/due.ts'
import {
    type Loaded,
    type LoadedJob,
    REPO_JOBS_DIR,
    jobByName,
    jobsDir,
    loadJobs,
} from '../jobs/load.ts'
import { jobNameOf, parseJob } from '../jobs/parse.ts'
import { type JobOutcome, runJob } from '../jobs/run.ts'
import {
    listStates,
    monthCost,
    setDisabled,
    resetJob,
    trust,
} from '../jobs/store.ts'
import { monthStart } from '../review/store.ts'
import { ago, table, until } from './format.ts'

export const CHECK_TEMPLATE = `kind = "check"
apps = ["shop"]
every = "6h"
run = ["bash", "{dir}/NAME.sh"]
cwd = "repo"
timeout = "5m"
network = false
fix = ["bash", "{dir}/NAME-fix.sh"]
fixPaths = ["package.json"]
`

export const AGENT_TEMPLATE = `kind = "agent"
apps = ["shop"]
every = "7d"
prompt = "NAME.md"
paths = ["src/**"]
budgetUsdPerRun = 1
model = "sonnet"
`

export const AGENT_PROMPT_TEMPLATE = `Describe here, in plain words, the one thing the agent should look for.
Say what counts as a problem and what does not.
`

export type JobsIo = {
    db: Db
    ctx: Ctx
    home: string
    // Where the copies of the apps are, when `home` is thrown away after.
    copiesFrom?: string
    configDir: string
    claudeBin?: string
    args: string[]
    dryRun: boolean
    print(value: unknown, text: () => string): void
}

function envOf(io: JobsIo): FixEnv {
    return {
        db: io.db,
        ctx: io.ctx,
        home: io.home,
        configDir: io.configDir,
        detectors: [],
        claudeBin: io.claudeBin,
    }
}

type Row = {
    name: string
    kind: string
    source: string
    trust: string
    apps: string[]
    lastRun: string | null
    nextRun: string | null
    result: string
    costUsdThisMonth: number
    disabled: boolean
}

function rowOf(
    io: Pick<JobsIo, 'db'>,
    loaded: LoadedJob,
    plans: JobPlan[],
    now: Date,
): Row {
    const { job } = loaded
    const states = listStates(io.db, job.name).filter((s) =>
        loaded.appIds.includes(s.appId),
    )
    const mine = plans.filter((p) => p.loaded === loaded)
    const last = states
        .map((s) => s.lastRun)
        .filter((v): v is string => v !== null)
        .toSorted()
        .at(-1)
    const next = mine
        .map((p) => p.next)
        .filter((v): v is Date => v !== null)
        .toSorted((a, b) => a.getTime() - b.getTime())[0]
    const broken = states.find((s) => s.lastStatus === 'broken')
    const refused = states.find((s) => s.lastStatus === 'refused')
    const found = states.reduce((n, s) => n + (s.lastFound ?? 0), 0)
    const disabled = states.some((s) => s.disabled)
    let result: string
    if (loaded.trust === 'untrusted')
        result = `waits for you: maintain jobs trust ${loaded.appIds[0]} ${job.name}`
    else if (loaded.trust === 'changed')
        result = `file changed: maintain jobs trust ${loaded.appIds[0]} ${job.name}`
    else if (disabled) result = `switched off: maintain jobs retry ${job.name}`
    else if (broken)
        result = `job ${job.name} is broken: ${broken.lastReason ?? 'unknown'}`
    else if (refused)
        result = `refused: ${refused.lastReason ?? 'the repo copy is not the trusted one'}`
    else if (states.length === 0) result = 'not run yet'
    else if (states.some((s) => s.lastStatus === 'limited'))
        result = 'waiting for the agent usage limit'
    else if (found > 0) result = `${found} finding${found === 1 ? '' : 's'}`
    else result = job.kind === 'check' ? 'green' : 'nothing found'
    return {
        name: job.name,
        kind: job.kind,
        source: job.source,
        trust: loaded.trust,
        apps: loaded.appIds,
        lastRun: last ?? null,
        nextRun: next?.toISOString() ?? null,
        result,
        costUsdThisMonth:
            job.kind === 'agent' ?
                monthCost(io.db, job.name, monthStart(now))
            :   0,
        disabled,
    }
}

export async function listRows(
    io: Pick<JobsIo, 'db' | 'ctx' | 'configDir'>,
): Promise<{
    rows: Row[]
    errors: Loaded['errors']
}> {
    const apps = listApps(io.db)
    const loaded = await loadJobs(io.ctx, io.db, io.configDir, apps)
    const now = io.ctx.now()
    const plans = planJobs(io.db, loaded.jobs, apps, now)
    return {
        rows: loaded.jobs
            .map((job) => rowOf(io, job, plans, now))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        errors: loaded.errors,
    }
}

function outcomeLine(app: string, outcome: JobOutcome): string {
    if (outcome.dry?.argv) return `${app}: ${outcome.dry.argv.join(' ')}`
    if (outcome.dry?.prompt)
        return `${app}: # Dossier (${outcome.dry.dossier?.length ?? 0} characters)\n\n${outcome.dry.dossier}\n\n# Prompt\n\n${outcome.dry.prompt}`
    const drops = Object.entries(outcome.drops)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')
    const cost = outcome.costUsd > 0 ? `, ${outcome.costUsd.toFixed(2)} $` : ''
    const reason = outcome.reason ? ` (${outcome.reason})` : ''
    return `${app}: ${outcome.status}${reason}, ${outcome.found} found${outcome.dropped ? `, ${outcome.dropped} dropped [${drops}]` : ''}${cost}`
}

async function loadOne(io: JobsIo, name: string, appName?: string) {
    const apps = listApps(io.db)
    const loaded = await loadJobs(io.ctx, io.db, io.configDir, apps)
    const appId = appName ? requireApp(io.db, appName).id : undefined
    const entry = jobByName(loaded, name, appId)
    if (!entry) {
        const broken = loaded.errors.find((e) =>
            e.file.endsWith(`/${name}.toml`),
        )
        throw new UserError(
            broken ? broken.message : `no job "${name}": see \`maintain jobs\``,
        )
    }
    return { entry, apps }
}

function nameArg(io: JobsIo, index: number, what: string): string {
    const value = io.args[index]
    if (!value) throw new UsageError(`${what} is missing`)
    return value
}

function headline(row: { result: string; name: string }): string {
    const at = row.result.indexOf(': ')
    return at > 0 && row.result.length > 28 ?
            row.result.slice(0, at)
        :   row.result
}

export async function jobsCommand(io: JobsIo): Promise<number> {
    const sub = io.args[0]
    if (sub === undefined || sub === 'list') {
        const { rows, errors } = await listRows(io)
        const now = io.ctx.now()
        io.print({ jobs: rows, errors }, () =>
            [
                rows.length === 0 ?
                    `no jobs yet: \`maintain jobs new check <name>\` writes one into ${jobsDir(io.configDir)}`
                :   table([
                        [
                            'JOB',
                            'KIND',
                            'APPS',
                            'LAST RUN',
                            'NEXT RUN',
                            'LAST RESULT',
                            'COST',
                        ],
                        ...rows.map((r) => [
                            r.name,
                            r.kind,
                            r.apps.join(', ') || '-',
                            ago(r.lastRun, now),
                            (
                                r.disabled
                                || (r.trust !== 'owner'
                                    && r.trust !== 'trusted')
                            ) ?
                                '-'
                            :   until(r.nextRun, now),
                            headline(r),
                            r.kind === 'agent' ?
                                `${r.costUsdThisMonth.toFixed(2)} $`
                            :   '-',
                        ]),
                    ]),
                ...rows
                    .filter((r) => headline(r) !== r.result)
                    .map((r) => `${r.name}: ${r.result}`),
                ...errors.map((e) => `${e.message}`),
            ].join('\n'),
        )
        return errors.length > 0 ? 1 : 0
    }
    if (sub === 'run') {
        const { entry } = await loadOne(
            io,
            nameArg(io, 1, 'a job name'),
            io.args[2],
        )
        const env = envOf(io)
        const apps = listApps(io.db)
        const targets = (
            io.args[2] ?
                [requireApp(io.db, io.args[2]).id]
            :   entry.appIds)
            .map((id) => apps.find((a) => a.id === id))
            .filter((a) => a !== undefined)
        if (targets.length === 0)
            throw new UserError(`the job ${entry.job.name} matches no app yet`)
        const results: { app: string; outcome: JobOutcome }[] = []
        for (const app of targets) {
            const given =
                io.copiesFrom === undefined ?
                    app
                :   await lendCopy(io.db, io.ctx, io.copiesFrom, io.home, app)
            const outcome = await runJob(env, entry, given, {
                dryRun: io.dryRun,
                manual: true,
            })
            results.push({ app: app.id, outcome })
        }
        io.print({ job: entry.job.name, results }, () =>
            results.map((r) => outcomeLine(r.app, r.outcome)).join('\n'),
        )
        return (
                !io.ctx.dry
                    && results.some(
                        (r) =>
                            r.outcome.status === 'broken'
                            || r.outcome.status === 'refused',
                    )
            ) ?
                1
            :   0
    }
    if (sub === 'new') {
        const kind = io.args[1]
        if (kind !== 'check' && kind !== 'agent')
            throw new UsageError('maintain jobs new <check|agent> <name>')
        const name = nameArg(io, 2, 'a job name')
        parseJob({
            file: join(io.configDir, 'jobs', `${name}.toml`),
            text: kind === 'check' ? CHECK_TEMPLATE : AGENT_TEMPLATE,
            source: 'global',
        })
        const dir = jobsDir(io.configDir)
        const file = join(dir, `${name}.toml`)
        if (existsSync(file))
            throw new UserError(`${file} already exists: pick another name`)
        mkdirSync(dir, { recursive: true })
        const written = [file]
        writeFileSync(
            file,
            (kind === 'check' ? CHECK_TEMPLATE : AGENT_TEMPLATE).replaceAll(
                'NAME',
                name,
            ),
        )
        if (kind === 'agent') {
            const prompt = join(dir, `${name}.md`)
            if (!existsSync(prompt)) {
                writeFileSync(prompt, AGENT_PROMPT_TEMPLATE)
                written.push(prompt)
            }
        }
        io.print(
            { written },
            () =>
                `${written.map((f) => `wrote ${f}`).join('\n')}\nedit it, then \`maintain jobs lint ${name}\``,
        )
        return 0
    }
    if (sub === 'lint') {
        const target = io.args[1]
        const results: { file: string; ok: boolean; message: string }[] = []
        if (target && (target.includes('/') || target.endsWith('.toml'))) {
            const file = target
            const text = await io.ctx.readFile(file)
            const source = file.includes(REPO_JOBS_DIR) ? 'repo' : 'global'
            try {
                if (text === null)
                    throw new UserError(`${file}: cannot read the file`)
                const job = parseJob({ file, text, source })
                results.push({
                    file,
                    ok: true,
                    message: `${job.name}: ok (${job.kind})`,
                })
            } catch (error) {
                results.push({
                    file,
                    ok: false,
                    message:
                        error instanceof Error ? error.message : String(error),
                })
            }
        } else {
            const loaded = await loadJobs(
                io.ctx,
                io.db,
                io.configDir,
                listApps(io.db),
            )
            for (const entry of loaded.jobs)
                if (!target || entry.job.name === target)
                    results.push({
                        file: entry.job.file,
                        ok: true,
                        message: `${entry.job.name}: ok (${entry.job.kind})`,
                    })
            for (const error of loaded.errors)
                if (!target || jobNameOf(error.file) === target)
                    results.push({
                        file: error.file,
                        ok: false,
                        message: error.message,
                    })
            if (target && results.length === 0)
                throw new UserError(`no job "${target}": see \`maintain jobs\``)
        }
        io.print({ results }, () =>
            results.length === 0 ?
                'no job files'
            :   results.map((r) => r.message).join('\n'),
        )
        return results.some((r) => !r.ok) ? 1 : 0
    }
    if (sub === 'trust') {
        const app = requireApp(io.db, nameArg(io, 1, 'an app'))
        const { entry } = await loadOne(
            io,
            nameArg(io, 2, 'a job name'),
            app.id,
        )
        if (entry.job.source !== 'repo')
            throw new UserError(
                `${entry.job.name} is your own job: only a job proposed by a repo needs trust`,
            )
        trust(io.db, app.id, entry.job.name, entry.job.hash, io.ctx.now())
        io.print(
            { app: app.id, job: entry.job.name, hash: entry.job.hash },
            () =>
                `trusted ${entry.job.name} on ${app.id} as the file is now: a change asks again`,
        )
        return 0
    }
    if (sub === 'retry' || sub === 'enable' || sub === 'disable') {
        const { entry } = await loadOne(io, nameArg(io, 1, 'a job name'))
        for (const appId of entry.appIds)
            if (sub === 'disable')
                setDisabled(io.db, entry.job.name, appId, true, false)
            else if (sub === 'enable')
                setDisabled(io.db, entry.job.name, appId, false, true)
            else resetJob(io.db, entry.job.name, appId)
        io.print({ job: entry.job.name, action: sub }, () =>
            sub === 'disable' ?
                `${entry.job.name} is switched off: \`maintain jobs enable ${entry.job.name}\` turns it back on`
            :   `${entry.job.name} is on and runs on the next tick`,
        )
        return 0
    }
    throw new UsageError(
        `unknown jobs command "${sub}": see \`maintain jobs --help\``,
    )
}

export type JobDueRow = {
    appId: string
    job: string
    kind: string
    lastRun: string | null
    nextRun: string | null
    due: boolean
    why: string
}

export async function jobDueRows(
    db: Db,
    ctx: Ctx,
    configDir: string,
): Promise<JobDueRow[]> {
    const apps = listApps(db)
    const loaded = await loadJobs(ctx, db, configDir, apps)
    const states = listStates(db)
    return planJobs(db, loaded.jobs, apps, ctx.now()).map((plan) => ({
        appId: plan.app.id,
        job: plan.loaded.job.name,
        kind: plan.loaded.job.kind,
        lastRun:
            states.find(
                (s) =>
                    s.job === plan.loaded.job.name && s.appId === plan.app.id,
            )?.lastRun ?? null,
        nextRun: plan.next?.toISOString() ?? null,
        due: plan.due,
        why:
            plan.skipped
            ?? `every ${Math.round(plan.loaded.job.every / 60_000)}m`,
    }))
}
