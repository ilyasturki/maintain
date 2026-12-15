import type { Detector } from '../../core/detector.ts'
import type { Severity } from '../../core/types.ts'
import { securityConfig, isAllowed, trackedFiles } from './common.ts'
import { worst } from './ranking.ts'

type Obj = Record<string, unknown>

const isObj = (value: unknown): value is Obj =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/
const SHA = /^[0-9a-f]{40}$/
const HEAD_REF =
    /github\.event\.pull_request\.head\.(sha|ref)|github\.head_ref|refs\/pull\/.+\/(head|merge)/
const ECHOED_SECRET = /\b(echo|printf)\b[^\n]*\$\{\{\s*secrets\./

function triggers(on: unknown): string[] {
    if (typeof on === 'string') return [on]
    if (Array.isArray(on)) return on.map(String)
    return isObj(on) ? Object.keys(on) : []
}

function steps(doc: Obj): { job: string; step: Obj }[] {
    if (!isObj(doc.jobs)) return []
    return Object.entries(doc.jobs).flatMap(([job, body]) =>
        isObj(body) && Array.isArray(body.steps) ?
            body.steps.filter(isObj).map((step) => ({ job, step }))
        :   [],
    )
}

function writeAll(doc: Obj): string[] {
    const where: string[] = []
    if (doc.permissions === 'write-all') where.push('workflow')
    if (isObj(doc.jobs))
        for (const [job, body] of Object.entries(doc.jobs))
            if (isObj(body) && body.permissions === 'write-all')
                where.push(`job ${job}`)
    return where
}

export function workflowRisks(
    path: string,
    text: string,
): { rule: string; severity: Severity; message: string; items: string[] }[] {
    const parsed: unknown = Bun.YAML.parse(text)
    if (!isObj(parsed)) return []
    const doc = parsed
    const on = triggers(doc.on ?? doc.true)
    const all = steps(doc)
    const risks = []

    if (on.includes('pull_request_target')) {
        const checkouts = all
            .filter(
                ({ step }) =>
                    typeof step.uses === 'string'
                    && step.uses.startsWith('actions/checkout')
                    && isObj(step.with)
                    && HEAD_REF.test(String(step.with.ref ?? '')),
            )
            .map(({ job }) => `job ${job}`)
        if (checkouts.length > 0)
            risks.push({
                rule: 'pull-request-target-checkout',
                severity: 'high' as const,
                message: `${path} runs pull_request_target and checks out the pull request's head, so untrusted code runs with write access and secrets.`,
                items: checkouts,
            })
    }

    const mutable = all
        .map(({ step }) => step.uses)
        .filter((uses): uses is string => typeof uses === 'string')
        .filter((uses) => {
            if (uses.startsWith('./') || uses.startsWith('docker://'))
                return false
            const [name = '', ref = ''] = uses.split('@')
            return !/^(actions|github)\//.test(name) && !SHA.test(ref)
        })
    if (mutable.length > 0)
        risks.push({
            rule: 'mutable-action-tag',
            severity: 'low' as const,
            message: `${path} references third-party actions by a tag or branch, which their owner can move.`,
            items: [...new Set(mutable)].toSorted(),
        })

    const wide = writeAll(doc)
    if (wide.length > 0)
        risks.push({
            rule: 'write-all-permissions',
            severity: 'medium' as const,
            message: `${path} grants permissions: write-all.`,
            items: wide,
        })

    const echoed = all
        .filter(
            ({ step }) =>
                typeof step.run === 'string' && ECHOED_SECRET.test(step.run),
        )
        .map(
            ({ job, step }) => `job ${job}: ${String(step.name ?? 'run step')}`,
        )
    if (echoed.length > 0)
        risks.push({
            rule: 'echoed-secret',
            severity: 'high' as const,
            message: `${path} prints a secret in a run step, which lands in the logs.`,
            items: echoed,
        })
    return risks
}

const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`

type Listed = {
    path: string
    rule: string
    severity: Severity
    message: string
    items: string[]
}

export const workflowRisk: Detector = {
    id: 'security/workflow-risk',
    watcher: 'security',
    title: 'GitHub Actions workflows avoid risky patterns',
    applies: () => true,
    async run(app, ctx) {
        const { allow } = await securityConfig(ctx, app)
        const listed: Listed[] = []
        for (const path of (await trackedFiles(ctx, app)).filter((p) =>
            WORKFLOW.test(p),
        )) {
            if (isAllowed(path, allow)) continue
            const text = await ctx.readFile(`${app.path}/${path}`)
            if (text === null) continue
            let risks
            try {
                risks = workflowRisks(path, text)
            } catch (error) {
                throw new Error(
                    `${path} is not valid YAML: ${(error as Error).message}`,
                    { cause: error },
                )
            }
            for (const risk of risks) listed.push({ path, ...risk })
        }
        if (listed.length === 0) return []
        const files = [...new Set(listed.map((r) => r.path))]
        const worstSeverity = worst(listed.map((r) => r.severity))
        const title =
            files.length === 1 ?
                `${plural(listed.length, 'risky pattern', 'risky patterns')} in ${files[0]}`
            :   `${plural(listed.length, 'risky pattern', 'risky patterns')} in ${files.length} workflows`
        return [
            {
                kind: 'workflow-risk',
                subject: 'workflows',
                severity: worstSeverity,
                title,
                detail: listed.map((r) => r.message).join('\n'),
                evidence: {
                    members: listed.map((r) => `${r.path}: ${r.rule}`),
                    workflows: files.map((path) => ({
                        path,
                        rules: listed
                            .filter((r) => r.path === path)
                            .map(({ rule, severity, message, items }) => ({
                                rule,
                                severity,
                                message,
                                items,
                            })),
                    })),
                },
                fix: 'manual',
                replaces: { kind: 'workflow-risk', subjectSuffix: '' },
            },
        ]
    },
}
