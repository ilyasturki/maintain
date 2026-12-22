import type { Attempt, Proof } from '../core/attempts.ts'
import type { Finding } from '../core/finding.ts'
import { loadConfigs, resolveFixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import type { FixEnv } from './env.ts'
import { computeDiff, scanClone } from './gates.ts'
import { git, gitOut } from './git.ts'
import {
    type ProofRun,
    detectProof,
    mayFailBefore,
    proofFocus,
    displayCommand,
    runProof,
    tail,
} from './proof.ts'
import { installDependencies } from './install.ts'
import { openingOf } from './look.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from './sandbox.ts'
import { detectorsFor } from '../jobs/detector.ts'
import { runGates } from './verify.ts'

export type Reproof = { ok: boolean; reason: string; proofs: Proof[] }

export async function reprove(
    env: FixEnv,
    finding: Finding,
    app: App,
    dir: string,
    branch: string,
    attempt: Attempt,
): Promise<Reproof> {
    const proofs: Proof[] = []
    const { ctx } = env
    const base = attempt.baseSha
    if (!base)
        return {
            ok: false,
            reason: 'the proven base commit is unknown',
            proofs,
        }
    const refusal = await sandboxRefusal(env)
    if (refusal) return { ok: false, reason: refusal, proofs }
    const { repo } = await loadConfigs(ctx, app, env.configDir)
    const limits = await resolveFixLimits(ctx, app, env.configDir)
    const timeout = limits.proofTimeoutMinutes * 60_000
    const sandbox = await sandboxActive(env)
    const how = attempt.how
    const network = how === 'recipe' && finding.recipe?.network === true
    const proofCtx = cloneCtx(env, { network, sandbox })
    const installCtx = cloneCtx(env, { network: true, sandbox })
    const checkout = async (ref: string): Promise<void> => {
        await git(env, dir, ['reset', '--hard', '-q'])
        await git(env, dir, ['clean', '-fdxq'])
        await gitOut(env, dir, ['checkout', '-q', '--detach', ref])
    }
    try {
        await checkout(base)
        const command = await detectProof(
            ctx,
            dir,
            repo.verify,
            app.stacks,
            proofFocus(finding),
        )
        await installDependencies(installCtx, dir, timeout, app.stacks)
        let baseline: ProofRun | null = null
        if (command.strength !== 'none') {
            baseline = await runProof(proofCtx, command, dir, timeout)
            if (!baseline.ok && !mayFailBefore(finding.detector))
                return {
                    ok: false,
                    reason: 'the app already fails its own checks on the proven base',
                    proofs,
                }
        }
        const opening =
            sandbox && command.strength !== 'strong' ?
                await openingOf(env, app, dir)
            :   null
        const detectors = await detectorsFor(env, finding)
        const before = await scanClone(ctx, detectors, app, dir)
        await checkout(branch)
        await installDependencies(installCtx, dir, timeout, app.stacks)
        await gitOut(env, dir, ['reset', '--soft', base])
        await gitOut(env, dir, ['add', '-A'])
        const diff = await computeDiff(env, dir, base)
        const after =
            command.strength === 'none' ?
                null
            :   await runProof(proofCtx, command, dir, timeout)
        const green = await runGates({
            env,
            finding,
            app,
            dir,
            base,
            diff,
            how,
            agentTouched:
                how === 'agent'
                || attempt.proofs.some((p) => p.name === 'agent'),
            extraPaths: attempt.diff?.files.map((f) => f.path) ?? [],
            limits,
            verifyText: displayCommand(command.argv),
            command,
            baseline,
            after,
            before,
            scanAfter: () => scanClone(ctx, detectors, app, dir),
            ...(opening ? { opens: () => opening.check('/') } : {}),
            add: (proof) => {
                proofs.push(proof)
                return proof
            },
        })
        const red = proofs.filter(
            (p) => !p.ok && p.name.startsWith('gate:') && p.level !== 'not-run',
        )
        return {
            ok: green,
            reason:
                green ?
                    'every check passes on the new commit'
                :   red.map((p) => `${p.name}: ${p.detail}`).join('; '),
            proofs,
        }
    } finally {
        await git(env, dir, ['reset', '--hard', '-q'])
        await git(env, dir, ['clean', '-fdxq'])
        await git(env, dir, ['checkout', '-q', '--detach'])
    }
}

// An undo is checked only against what came after the change: without it, the app must work as well as with it.
export async function breaksWithout(
    env: FixEnv,
    finding: Finding,
    app: App,
    dir: string,
    base: string,
    branch: string,
): Promise<string | null> {
    if (await sandboxRefusal(env)) return null
    const { ctx } = env
    const { repo } = await loadConfigs(ctx, app, env.configDir)
    const limits = await resolveFixLimits(ctx, app, env.configDir)
    const timeout = limits.proofTimeoutMinutes * 60_000
    const sandbox = await sandboxActive(env)
    const proofCtx = cloneCtx(env, { network: false, sandbox })
    const installCtx = cloneCtx(env, { network: true, sandbox })
    const check = async (ref: string): Promise<ProofRun | null> => {
        await git(env, dir, ['reset', '--hard', '-q'])
        await git(env, dir, ['clean', '-fdxq'])
        await gitOut(env, dir, ['checkout', '-q', '--detach', ref])
        const command = await detectProof(
            ctx,
            dir,
            repo.verify,
            app.stacks,
            proofFocus(finding),
        )
        if (command.strength === 'none') return null
        await installDependencies(installCtx, dir, timeout, app.stacks)
        return await runProof(proofCtx, command, dir, timeout)
    }
    const without = await check(branch)
    if (!without || without.ok) return null
    const withIt = await check(base)
    return withIt?.ok ?
            `the checks fail without this change: ${tail(without.output, 12)}`
        :   null
}
