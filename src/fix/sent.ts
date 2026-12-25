import {
    type Sending,
    dropSending,
    keepSending,
    sendingOf,
} from '../core/sending.ts'
import type { Finding } from '../core/finding.ts'
import type { App } from '../core/registry.ts'
import { contains, syncClone } from './clone.ts'
import type { Place } from './deliver.ts'
import { ENDINGS } from './endings.ts'
import { FixError, type FixEnv } from './env.ts'
import { gitOut } from './git.ts'
import { gh, mergePullRequest } from './publish.ts'

export async function mergeKept(
    env: FixEnv,
    id: string,
    sending: Sending & { prUrl: string },
): ReturnType<typeof mergePullRequest> {
    keepSending(env.db, id, sending)
    const merged = await mergePullRequest(env, sending.prUrl, sending.sha)
    if ('error' in merged && !merged.unread) dropSending(env.db, id)
    return merged
}

export type Sent = Sending & { place: Place }

// What a stop kept from being recorded, when it did go online.
export async function sentBefore(
    env: FixEnv,
    finding: Finding,
    app: App,
): Promise<Sent | null> {
    const sending = sendingOf(env.db, finding.id)
    if (!sending) return null
    if (sending.prUrl) {
        const view = await gh(env, [
            'pr',
            'view',
            sending.prUrl,
            '--json',
            'mergeCommit,state',
        ])
        if (view.code !== 0)
            throw new FixError(
                `${sending.prUrl} could not be read, and it may be merged already`,
                ENDINGS.unreachable,
            )
        const { mergeCommit } = JSON.parse(view.stdout) as {
            mergeCommit?: { oid?: string } | null
        }
        if (mergeCommit?.oid)
            return { ...sending, sha: mergeCommit.oid, place: 'sent' }
    } else {
        const { dir, baseRef } = await syncClone(env, app)
        const base = await gitOut(env, dir, ['rev-parse', baseRef])
        if (await contains(env, dir, base, sending.sha))
            return {
                ...sending,
                place: baseRef.startsWith('upstream/') ? 'sent' : 'saved',
            }
    }
    dropSending(env.db, finding.id)
    return null
}
