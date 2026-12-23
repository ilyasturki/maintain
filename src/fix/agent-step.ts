import { isPlain } from '../api/sentences.ts'
import { fixPrompt, type Situation } from '../agent/prompt.ts'
import { runRecorded } from '../agent/record.ts'
import type { AgentResult } from '../agent/run.ts'
import { FIX_SCHEMA, type FixVerdict } from '../agent/schema.ts'
import { getChange, lastQuestion, patchChange } from '../core/changes.ts'
import type { Finding } from '../core/finding.ts'
import { knownTrouble } from '../core/noticed.ts'
import type { App } from '../core/registry.ts'
import { buildPrompt } from '../review/build.ts'
import type { FixEnv } from './env.ts'
import { addAuthored } from './folder.ts'
import { type HandCall, deskOf, openHands, planOf } from './hands.ts'

export const AGENT_MODEL = 'sonnet'

const MINUTE = 60_000

export function minutesFor(finding: Pick<Finding, 'fix' | 'watcher'>): number {
    if (finding.fix === 'feature') return 60
    switch (finding.watcher) {
        case 'security':
        case 'review':
        case 'ci':
        case 'prod':
            return 40
        case 'deps':
            return 30
        default:
            return 20
    }
}

export const deadlineOf = (env: FixEnv, finding: Finding): number =>
    env.ctx.now().getTime() + minutesFor(finding) * MINUTE

export type AgentStep = {
    app: App
    finding: Finding
    dir: string
    shell: boolean
    paths: string[]
    check?: string
    failure?: string
    previous?: string
    continued: boolean
    dossier: string
    budgetUsd: number
    deadline: number
}

export type AgentStepResult = {
    result: AgentResult<FixVerdict>
    costUsd: number
    calls: HandCall[]
}

export async function runAgentStep(
    env: FixEnv,
    step: AgentStep,
): Promise<AgentStepResult> {
    const { db } = env
    const { app, finding, dir } = step
    const timeoutMs =
        env.agentTimeoutMs
        ?? Math.max(1000, step.deadline - env.ctx.now().getTime())
    const question = lastQuestion(db, finding.id)
    const change = getChange(db, finding.id)
    const input: Situation = {
        paths: step.paths,
        rules: app.rules ?? [],
        shell: step.shell,
        check: step.check,
        failure: step.failure,
        previous: step.previous,
        answered: question?.answer ? question : null,
        continued: step.continued,
        known: knownTrouble(db, app.id),
    }
    const onPlan = (what: string): void => patchChange(db, finding.id, { what })
    const onWrite = (path: string): void => addAuthored(dir, [path])
    const open =
        step.shell ?
            openHands(env, { dir, timeoutMs, onPlan, onWrite })
        :   undefined
    const once = (
        budgetUsd: number,
        resume?: string,
    ): Promise<AgentResult<FixVerdict>> =>
        runRecorded<FixVerdict>(
            env,
            {
                appId: app.id,
                changeId: finding.id,
                purpose: finding.fix === 'feature' ? 'build' : 'fix',
            },
            {
                cwd: open ? deskOf(env.home, finding.id) : dir,
                prompt:
                    finding.fix === 'feature' ?
                        buildPrompt({
                            ...input,
                            finding,
                            asked: change.asked,
                            dossier: step.dossier,
                        })
                    :   fixPrompt({ ...input, finding }),
                schema: FIX_SCHEMA,
                budgetUsd: Math.max(0.01, budgetUsd),
                timeoutMs,
                access: open ? 'shell' : 'edit',
                model: AGENT_MODEL,
                ...(open ? { hands: open.hands } : {}),
                ...(resume ? { resume } : {}),
            },
        )
    try {
        let result = await once(step.budgetUsd, change.resume ?? undefined)
        let costUsd = result.costUsd
        const sessionGone =
            change.resume !== null
            && !result.ok
            && !result.limited
            && result.costUsd === 0
            && !env.signal?.aborted
        if (sessionGone) {
            result = await once(step.budgetUsd)
            costUsd += result.costUsd
        }
        patchChange(db, finding.id, { resume: result.sessionId })
        const plan = planOf(result.structured?.plan)
        if (plan && !getChange(db, finding.id).what) onPlan(plan)
        return { result, costUsd, calls: open?.calls ?? [] }
    } finally {
        await open?.stop()
    }
}

export type Asked = { text: string; answers: string[] }

const FILE_NAME =
    /\b[\w-]+\.(?:[cm]?[jt]sx?|json|toml|ya?ml|css|html?|svelte|vue|py|rs|go|md|sql|sh)\b/i

const readable = (text: string): boolean =>
    isPlain(text) && !FILE_NAME.test(text)

export const UNCLEAR =
    'Your question cannot be shown to the owner, who is not technical. Ask it again in plain words, without file names or technical words, with two to four short answers in plain words.'

export const OPEN_QUESTION: Asked = {
    text: 'The AI needs a choice from you to go on: how should this work for the people using your app?',
    answers: ['The simplest way', 'The most complete way'],
}

export function questionOf(verdict: FixVerdict): Asked | null {
    const text = verdict.question?.trim() ?? ''
    const answers = [
        ...new Set(
            (verdict.answers ?? []).map((a) => a.trim()).filter(Boolean),
        ),
    ].slice(0, 4)
    return text && answers.length >= 2 && [text, ...answers].every(readable) ?
            { text, answers }
        :   null
}
