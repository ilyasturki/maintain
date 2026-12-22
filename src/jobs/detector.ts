import type { Detector } from '../core/detector.ts'
import type { Finding } from '../core/finding.ts'
import { listApps } from '../core/registry.ts'
import type { FixEnv } from '../fix/env.ts'
import { folderOf } from '../fix/git.ts'
import { cloneCtx, sandboxActive } from '../fix/sandbox.ts'
import { execCheck } from './check.ts'
import { REPO_JOBS_DIR, jobByName, loadJobs, ownScripts } from './load.ts'
import { expandArg } from './parse.ts'
import { checkRaw, detectorIdOf, jobScratch, openState } from './run.ts'
import { join } from 'node:path'

export async function detectorsFor(
    env: FixEnv,
    finding: Finding,
): Promise<Detector[]> {
    if (finding.watcher !== 'jobs' || finding.kind !== 'check')
        return env.detectors
    const name = finding.detector.replace(/^job\//, '')
    const apps = listApps(env.db)
    const loaded = await loadJobs(env.ctx, env.db, env.configDir, apps)
    const entry = jobByName(loaded, name, finding.appId)
    const id = detectorIdOf(name)
    const trusted = entry?.trust === 'owner' || entry?.trust === 'trusted'
    const job = trusted && entry?.job.kind === 'check' ? entry.job : null
    const detector: Detector = {
        id,
        watcher: 'jobs',
        title: `your job ${name}`,
        applies: () => true,
        async run(app) {
            if (!job)
                throw new Error(
                    `the job ${name} is not there any more or is not trusted`,
                )
            const cwd = folderOf(app.path)
            const dir =
                job.source === 'repo' ? join(cwd, REPO_JOBS_DIR) : job.dir
            const argv = job.run.map((arg) => expandArg(arg, { dir }))
            const run = cloneCtx(env, {
                network: job.network,
                sandbox: await sandboxActive(env),
                scratch: jobScratch(env, app),
                files: ownScripts(env.configDir, argv),
            })
            const outcome = await execCheck(run, job, argv, {
                cwd,
                env: {
                    MAINTAIN_JOB: job.name,
                    MAINTAIN_APP: finding.appId,
                    MAINTAIN_STATE: await openState(run, env, job, app, cwd),
                },
            })
            if (outcome.status === 'broken') throw new Error(outcome.reason)
            return outcome.status === 'green' ?
                    []
                :   outcome.findings.map((found) => checkRaw(job, found))
        },
    }
    return [...env.detectors, detector]
}
