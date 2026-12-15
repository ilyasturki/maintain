import type { ActionResponse, FindingSummary } from '../../../src/api/types.ts'
import { act, type FindingAction } from './api.ts'
import { ask } from './confirm.svelte.ts'
import { refreshShared, store } from './store.svelte.ts'
import { showToast } from './toast.svelte.ts'
import { inAbout, plural } from './words.ts'

const DONE: Record<FindingAction, string> = {
    approve: 'approved',
    reject: 'rejected',
    undo: 'undone',
    fix: 'fix requested',
    dismiss: 'dismissed',
    reopen: 'reopened',
    'cancel-intent': 'request cancelled',
}

const STARTED: Partial<Record<FindingAction, string>> = {
    approve: 'building, this can take a few minutes',
    fix: 'fixing, this can take a few minutes',
}

const REVERSE: Partial<Record<FindingAction, FindingAction>> = {
    approve: 'cancel-intent',
    reject: 'cancel-intent',
    undo: 'cancel-intent',
    fix: 'cancel-intent',
    dismiss: 'reopen',
    reopen: 'dismiss',
}

const ING: Partial<Record<FindingAction, string>> = {
    approve: 'merging',
    reject: 'rejecting',
    undo: 'undoing',
    fix: 'fixing',
}

export function resultText(
    action: FindingAction,
    idea: boolean,
    response: ActionResponse,
): string {
    const { outcome, finding } = response
    if (
        outcome.status === 'queued'
        && outcome.ran === false
        && finding.intent
    ) {
        const lead =
            action === 'approve' ?
                idea ? 'approved, building'
                :   'approved, merging'
            : action === 'reject' ? 'rejected, settling'
            : action === 'undo' ? 'undo requested, reverting'
            : 'fix requested, starting'
        return `${lead} on the next pass, ${inAbout(outcome.nextPassSeconds)}`
    }
    if (outcome.status === 'started') return STARTED[action] ?? 'working on it'
    if (outcome.status === 'skipped')
        return `could not do it${outcome.reason ? `: ${outcome.reason}` : ''}`
    if (outcome.status === 'needs_you')
        return `needs you${outcome.reason ? `: ${outcome.reason}` : ''}`
    if (action === 'approve' && finding.state === 'merged') return 'merged'
    if (action === 'approve' && idea) return 'built, waiting for your review'
    if (action === 'fix' && finding.state === 'proposed')
        return 'fix ready, waiting for your approval'
    if (action === 'fix' && finding.state === 'merged')
        return 'fixed and merged'
    if (action === 'fix' && finding.state === 'gave_up')
        return 'the fix did not work'
    if (action === 'undo' && finding.state === 'reverted') return 'merge undone'
    return DONE[action]
}

type Target = Pick<FindingSummary, 'id' | 'appId'> & {
    fix?: string
    state?: string
    files?: number
    checks?: string
}

export async function perform(
    finding: Target,
    action: FindingAction,
    options: { reason?: string; after?: () => Promise<void> | void } = {},
): Promise<boolean> {
    if (store.offline) {
        showToast('The tool is not answering, so nothing was sent.')
        return false
    }
    const refresh = async () => {
        await refreshShared()
        await options.after?.()
    }
    const idea = finding.fix === 'feature'
    if (ING[action])
        showToast(
            `${finding.appId}: ${action === 'approve' && idea ? 'building' : ING[action]}…`,
        )
    let response: ActionResponse
    try {
        response = await act(finding.id, action, options.reason)
    } catch (error) {
        showToast(error instanceof Error ? error.message : String(error))
        await refresh()
        return false
    }
    const reverse =
        response.finding.intent || !ING[action] ? REVERSE[action] : undefined
    showToast(
        `${finding.appId}: ${resultText(action, idea, response)}`,
        reverse ?
            async () => {
                try {
                    await act(finding.id, reverse)
                } catch (error) {
                    showToast(
                        error instanceof Error ? error.message : String(error),
                    )
                }
                await refresh()
            }
        :   null,
    )
    await refresh()
    return response.outcome.status !== 'skipped'
}

export async function approve(
    finding: Target,
    options: { after?: () => Promise<void> | void } = {},
): Promise<boolean> {
    if (finding.fix !== 'feature') {
        const lines = [
            finding.files ?
                `${plural(finding.files, 'file')} will change.`
            :   '',
            finding.checks ?? '',
        ].filter(Boolean)
        const yes = await ask({
            title: `Merge this change into main of ${finding.appId}?`,
            lines,
            yes: 'Merge',
        })
        if (!yes) return false
    }
    return perform(finding, 'approve', options)
}

export async function performGroup(
    row: { findingIds: string[]; appId: string },
    action: 'fix' | 'dismiss',
): Promise<void> {
    if (store.offline) {
        showToast('The tool is not answering, so nothing was sent.')
        return
    }
    const many = row.findingIds.length > 1
    if (action === 'fix')
        showToast(
            `${row.appId}: fixing${many ? ` ${plural(row.findingIds.length, 'finding')}` : ''}…`,
        )
    const settled = await Promise.allSettled(
        row.findingIds.map((id) => act(id, action)),
    )
    const results = settled.flatMap((entry) =>
        entry.status === 'fulfilled' ? [entry.value] : [],
    )
    const failed = settled.find((entry) => entry.status === 'rejected')
    const failure =
        failed?.status === 'rejected' ?
            failed.reason instanceof Error ?
                failed.reason.message
            :   String(failed.reason)
        :   null
    const refresh = refreshShared
    const worked = results.filter((r) => r.outcome.status !== 'skipped')
    const message =
        results.length === 0 ? (failure ?? 'nothing to do')
        : action === 'dismiss' ? 'dismissed'
        : worked.length === 0 ?
            `could not fix it: ${results[0]?.outcome.reason ?? ''}`
        : results.every((r) => r.outcome.status === 'queued') ?
            `fix requested, starting on the next pass, ${inAbout(results[0]?.outcome.nextPassSeconds)}`
        :   'fixing, this can take a few minutes'
    showToast(
        `${row.appId}: ${message}`,
        action === 'dismiss' && results.length > 0 ?
            async () => {
                await Promise.allSettled(
                    row.findingIds.map((id) => act(id, 'reopen')),
                )
                await refresh()
            }
        :   null,
    )
    await refresh()
}
