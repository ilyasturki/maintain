import { START_GATE } from './endings.ts'
import type { Proof } from '../core/attempts.ts'
import type { Ctx } from '../core/ctx.ts'
import { git } from './git.ts'
import { failsBefore } from '../core/checks.ts'
import { type Finding, fingerprint } from '../core/finding.ts'
import type { FixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import type { FixEnv } from './env.ts'
import { stillOf } from './git.ts'
import {
    type CiCheck,
    type Diff,
    type ScanResult,
    gateDetector,
    gateNoNew,
    gatePaths,
    gateSecrets,
    gateSize,
    gateTestIntegrity,
    gateTests,
    pathPolicyFor,
} from './gates.ts'
import { type ProofCommand, type ProofRun, tail, worsened } from './proof.ts'
import type { LockfileCheck } from './reinstall.ts'
import { gateOlder } from './rules.ts'

export const GATE_WORDS: Record<string, string> = {
    'gate:paths': 'it changed files it may not touch',
    'gate:size': 'it changed much more than expected',
    'gate:install': 'the app no longer installs after the change',
    'gate:tests-kept': 'it removed or skipped tests',
    'gate:older': 'it would put a package back to an older version',
    'gate:no-secret': 'it would have committed a secret',
    'gate:proof': "the app's own checks fail after the change",
    'gate:bug': 'the bug is still there after the change',
    'gate:detector-clean': 'the problem is still reported after the change',
    'gate:no-new-findings': 'the change creates a new problem',
    'gate:test-integrity': 'the agent weakened the tests',
    'gate:start': 'the app no longer opens after the change',
    'gate:rules': 'it breaks a rule of the owner',
    'gate:lockfile': 'the lockfile and the manifest disagree after the change',
}

export const gateWords = (name: string): string => GATE_WORDS[name] ?? name

export type GateInput = {
    env: FixEnv
    finding: Finding
    app: App
    dir: string
    base: string
    diff: Diff
    how: 'recipe' | 'agent'
    agentTouched: boolean
    extraPaths: string[]
    limits: FixLimits
    verifyText: string
    command: ProofCommand
    baseline: ProofRun | null
    after: ProofRun | null
    before: ScanResult
    scanAfter: () => Promise<ScanResult>
    add: (proof: Proof) => Proof
    lockfile?: LockfileCheck | null
    install?: Proof | null
    opens?: () => Promise<Proof[]>
}

async function ciCheck(ctx: Ctx, input: GateInput): Promise<CiCheck | null> {
    const { finding, after, verifyText } = input
    const dir = stillOf(input.dir)
    if (!finding.detector.startsWith('ci/')) return null
    if (finding.detector === 'ci/red') {
        if (!after)
            return {
                ok: true,
                notRun: true,
                detail: 'not run: no proof command to rerun',
            }
        return {
            ok: after.ok,
            detail:
                after.ok ?
                    `${verifyText} passes, the check the red run was running`
                :   `${verifyText} still fails`,
        }
    }
    if (finding.detector === 'ci/missing') {
        const files = await ctx.glob('.github/workflows/*.{yml,yaml}', dir)
        if (files.length === 0)
            return { ok: false, detail: 'no workflow file was written' }
        for (const file of files) {
            const text = (await ctx.readFile(`${dir}/${file}`)) ?? ''
            try {
                const parsed = Bun.YAML.parse(text) as Record<
                    string,
                    unknown
                > | null
                if (
                    !parsed
                    || typeof parsed !== 'object'
                    || !('jobs' in parsed)
                    || !('on' in parsed || 'true' in parsed)
                )
                    return {
                        ok: false,
                        detail: `${file} has no trigger or no jobs`,
                    }
            } catch (error) {
                return {
                    ok: false,
                    detail: `${file} is not valid YAML: ${(error as Error).message.slice(0, 120)}`,
                }
            }
        }
        return {
            ok: true,
            detail: `${files.join(', ')} written and parsed as a workflow`,
        }
    }
    return {
        ok: true,
        notRun: true,
        detail: 'not run: the post-merge watch reads this one',
    }
}

export async function runGates(input: GateInput): Promise<boolean> {
    const { env, finding, app, dir, base, diff, add } = input
    const gates: Proof[] = []
    const record = (proof: Proof): Proof => {
        gates.push(proof)
        return add(proof)
    }
    const statics = [
        record(
            gatePaths(
                diff,
                pathPolicyFor(
                    finding,
                    input.agentTouched ? 'agent' : input.how,
                    input.extraPaths,
                ),
            ),
        ),
        record(gateSize(diff, input.limits)),
        record(gateTests(diff)),
        record(gateSecrets(diff)),
        record(await gateOlder(env, dir, base, diff)),
        ...(input.lockfile ?
            [
                record({
                    name: 'gate:lockfile',
                    ok: input.lockfile.ok,
                    detail: input.lockfile.detail,
                    durationMs: input.lockfile.durationMs,
                }),
            ]
        :   []),
        ...(input.install ? [record(input.install)] : []),
        ...(input.agentTouched ?
            [record(await gateTestIntegrity(env, dir, base, diff, finding))]
        :   []),
    ]
    const skip = (name: string): Proof =>
        record({
            name,
            ok: false,
            detail: 'not run: an earlier gate failed',
            durationMs: 0,
            level: 'not-run',
        })
    if (!statics.every((g) => g.ok)) {
        skip('gate:proof')
        skip('gate:detector-clean')
        skip('gate:no-new-findings')
        return false
    }
    const { after, baseline, verifyText } = input
    let proofOk = true
    let proofDetail = 'not run: there is no proof command for this app'
    let notRun = true
    let stillRed = false
    if (after && baseline) {
        notRun = false
        const lenient = !baseline.ok && !failsBefore(finding.detector)
        const worse = lenient ? worsened(baseline, after) : null
        proofOk = after.ok || (lenient && worse === null)
        stillRed = lenient && !after.ok && proofOk
        proofDetail =
            after.ok ? `${verifyText} passes`
            : stillRed ? `${verifyText} fails as it did before the change`
            : worse ? `${verifyText} is worse than before the change, ${worse}`
            : after.timedOut ? `${verifyText} timed out`
            : `${verifyText} fails:\n${tail(after.output, 12)}`
        if (after.ok && baseline.passed !== null && after.passed !== null) {
            if (after.passed < baseline.passed) {
                proofOk = false
                proofDetail = `fewer tests pass than at baseline (${after.passed} against ${baseline.passed})`
            } else
                proofDetail += `, ${after.passed} tests pass (baseline ${baseline.passed})`
        }
        if (after.ok && after.warnings > baseline.warnings)
            proofDetail += `; ${after.warnings - baseline.warnings} new warnings against the baseline`
    } else if (after) {
        notRun = false
        proofOk = after.ok
        proofDetail = after.ok ? `${verifyText} passes` : `${verifyText} fails`
    }
    record({
        name: 'gate:proof',
        ok: proofOk,
        detail: proofDetail,
        durationMs: after?.durationMs ?? 0,
        ...(notRun ? { level: 'not-run' as const } : {}),
        ...(stillRed ? { level: 'amber' as const } : {}),
    })
    if (proofOk)
        for (const proof of (await input.opens?.()) ?? [])
            if (proof.name === START_GATE) record(proof)
            else add(proof)
    const afterScan = await input.scanAfter()
    const fixedKey = fingerprint(
        app.id,
        finding.detector,
        finding.kind,
        finding.subject,
    )
    record(
        gateDetector(
            finding,
            afterScan,
            fixedKey,
            await ciCheck(env.ctx, input),
        ),
    )
    // A lockfile a recipe adds only shows the holes that were already there.
    if (input.how === 'recipe')
        for (const [key, { evidence }] of afterScan.findings) {
            const lockfile = (evidence as { lockfile?: string } | undefined)
                ?.lockfile
            if (!lockfile) continue
            const had = await git(env, dir, [
                'cat-file',
                '-e',
                `${input.base}:${lockfile}`,
            ])
            if (had.code !== 0) afterScan.findings.delete(key)
        }
    record(
        gateNoNew(
            input.before,
            afterScan,
            finding.detector === 'ci/missing' && !app.remote ?
                ['ci/not-running']
            :   [],
        ),
    )
    return gates.every((p) => p.ok)
}
