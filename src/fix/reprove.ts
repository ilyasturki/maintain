import type { Attempt, Proof } from '../core/attempts.ts'
import { failsBefore } from '../core/checks.ts'
import type { Finding } from '../core/finding.ts'
import { loadConfigs, resolveFixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import { detachAt } from './clone.ts'
import { FixError, type FixEnv } from './env.ts'
import { type Diff, computeDiff, scanClone } from './gates.ts'
import { prepareFlake } from './flake.ts'
import { checkTree, layTree } from './folder.ts'
import { gitOut, stillOf } from './git.ts'
import {
    type ProofRun,
    detectProof,
    proofFocus,
    displayCommand,
    runProof,
    tail,
} from './proof.ts'
import { installDependencies } from './install.ts'
import { type Opening, openingOf, pageOf } from './look.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from './sandbox.ts'
import { detectorsFor } from '../jobs/detector.ts'
import { runGates } from './verify.ts'

export type Reproof = {
    ok: boolean
    reason: string
    proofs: Proof[]
    diff?: Diff
    opening?: Opening | null
}

export const pageProven = (proofs: readonly Proof[]): string =>
    pageOf(
        proofs
            .map(({ detail }) => / its page (\S+) answers$/.exec(detail)?.[1])
            .find(Boolean),
    )

export async function reprove(
    env: FixEnv,
    finding: Finding,
    app: App,
    dir: string,
    branch: string,
    attempt: Attempt,
    // What someone else wrote on it: their files are theirs to change.
    added: string[] = [],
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
    const still = stillOf(dir)
    const install = () =>
        installDependencies(installCtx, dir, timeout, app.stacks, still)
    try {
        await detachAt(env, dir, base)
        await layTree(env, dir, base, 'all')
        await prepareFlake(env, app, dir, sandbox)
        const command = await detectProof(
            ctx,
            still,
            repo.verify,
            app.stacks,
            proofFocus(finding),
        )
        await install()
        let baseline: ProofRun | null = null
        if (command.strength !== 'none') {
            baseline = await runProof(proofCtx, command, dir, timeout)
            if (
                !baseline.ok
                && !failsBefore(finding.detector)
                && attempt.proofs.some(
                    ({ name, ok }) => name === 'baseline' && ok,
                )
            )
                return {
                    ok: false,
                    reason: 'the app already fails its own checks on the proven base',
                    proofs,
                }
        }
        const opening = sandbox ? await openingOf(env, app, dir, base) : null
        const page = pageProven(attempt.proofs)
        const detectors = await detectorsFor(env, finding)
        const before = await scanClone(ctx, detectors, app, still)
        const tree = await gitOut(env, dir, ['rev-parse', `${branch}^{tree}`])
        await checkTree(env, dir, base, tree)
        await detachAt(env, dir, branch)
        await layTree(env, dir, tree, 'all')
        await install()
        const diff = await computeDiff(env, dir, base, tree)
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
            extraPaths: [
                ...(attempt.diff?.files.map((f) => f.path) ?? []),
                ...added,
            ],
            limits,
            verifyText: displayCommand(command.argv),
            command,
            baseline,
            after,
            before,
            scanAfter: () => scanClone(ctx, detectors, app, still),
            ...(opening ? { opens: () => opening.check(page) } : {}),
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
            diff,
            opening,
        }
    } catch (error) {
        if (!(error instanceof FixError)) throw error
        return { ok: false, reason: error.message, proofs }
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
        await detachAt(env, dir, ref)
        await layTree(env, dir, ref, 'all')
        await prepareFlake(env, app, dir, sandbox)
        const command = await detectProof(
            ctx,
            stillOf(dir),
            repo.verify,
            app.stacks,
            proofFocus(finding),
        )
        if (command.strength === 'none') return null
        await installDependencies(
            installCtx,
            dir,
            timeout,
            app.stacks,
            stillOf(dir),
        )
        return await runProof(proofCtx, command, dir, timeout)
    }
    const without = await check(branch)
    if (!without || without.ok) return null
    const withIt = await check(base)
    return withIt?.ok ?
            `the checks fail without this change: ${tail(without.output, 12)}`
        :   null
}
