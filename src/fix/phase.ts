import { type Phase, fixEnvOf } from '../daemon/types.ts'
import type { AttemptResult } from './attempt.ts'
import { type QueueResult, processQueue } from './queue.ts'
import { seeApps } from './starts.ts'

export function describeQueue(result: QueueResult): string[] {
    const { unchosen } = result
    return [
        ...(unchosen.length > 0 ?
            [
                `no mode chosen for ${unchosen.length} app${unchosen.length === 1 ? '' : 's'} with fixes waiting: nothing fixed there until \`maintain mode\``,
            ]
        :   []),
        ...result.watched.map(
            (w) => `watch ${w.findingId.slice(0, 8)}: ${w.outcome}`,
        ),
        ...result.intents.map(
            (i) => `${i.intent} ${i.findingId.slice(0, 8)}: ${i.status}`,
        ),
        ...result.attempts
            .filter((a) => a.status !== 'skipped')
            .map((a) => `fix ${a.findingId.slice(0, 8)}: ${a.status}`),
        ...skippedOncePerReason(result.attempts),
    ]
}

export const fixPhase: Phase = {
    name: 'fix',
    async run(tick) {
        const { ctx, ...env } = fixEnvOf(tick)
        const did = describeQueue(
            await processQueue(ctx, { ...env, app: tick.app }),
        )
        await seeApps({ ...env, ctx }, tick.app)
        return { did }
    },
}

export function skippedOncePerReason(attempts: AttemptResult[]): string[] {
    const reasons = new Map<string, number>()
    for (const a of attempts)
        if (a.status === 'skipped')
            reasons.set(
                a.reason ?? 'no reason given',
                (reasons.get(a.reason ?? 'no reason given') ?? 0) + 1,
            )
    return [...reasons].map(
        ([reason, count]) =>
            `fix skipped for ${count} finding${count === 1 ? '' : 's'}: ${reason}`,
    )
}
