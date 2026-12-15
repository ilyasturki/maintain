import type { Phase } from '../daemon/types.ts'
import type { AttemptResult } from './attempt.ts'
import { processQueue } from './queue.ts'

export const fixPhase: Phase = {
    name: 'fix',
    async run({ db, ctx, home, configDir, detectors }) {
        const result = await processQueue(ctx, {
            db,
            home,
            configDir,
            detectors,
            claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
        })
        return {
            did: [
                ...(result.unchosen.length > 0 ?
                    [
                        `no mode chosen for ${result.unchosen.length} app${result.unchosen.length === 1 ? '' : 's'} with fixes waiting: nothing fixed there until \`maintain mode\``,
                    ]
                :   []),
                ...result.watched.map(
                    (w) => `watch ${w.findingId.slice(0, 8)}: ${w.outcome}`,
                ),
                ...result.intents.map(
                    (i) =>
                        `${i.intent} ${i.findingId.slice(0, 8)}: ${i.status}`,
                ),
                ...result.attempts
                    .filter((a) => a.status !== 'skipped')
                    .map((a) => `fix ${a.findingId.slice(0, 8)}: ${a.status}`),
                ...skippedOncePerReason(result.attempts),
            ],
        }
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
