import type { FindingSummary } from '../../../src/api/types.ts'
import { act, type FindingAction } from './api.ts'
import { refreshShared } from './store.svelte.ts'
import { showToast } from './toast.svelte.ts'

const DONE: Record<FindingAction, string> = {
    approve: 'Approved, merging on the next pass',
    reject: 'Rejected',
    undo: 'Undo requested',
    fix: 'Fix requested',
    dismiss: 'Dismissed',
    reopen: 'Reopened',
    'cancel-intent': 'Request cancelled',
}

const REVERSE: Partial<Record<FindingAction, FindingAction>> = {
    approve: 'cancel-intent',
    reject: 'cancel-intent',
    undo: 'cancel-intent',
    fix: 'cancel-intent',
    dismiss: 'reopen',
    reopen: 'dismiss',
}

export async function perform(
    finding: Pick<FindingSummary, 'id' | 'appId'> & { fix?: string },
    action: FindingAction,
    options: { reason?: string; after?: () => Promise<void> | void } = {},
): Promise<boolean> {
    try {
        await act(finding.id, action, options.reason)
    } catch (error) {
        showToast(error instanceof Error ? error.message : String(error))
        await refreshShared()
        await options.after?.()
        return false
    }
    const reverse = REVERSE[action]
    const refresh = async () => {
        await refreshShared()
        await options.after?.()
    }
    const done =
        finding.fix === 'feature' && action === 'approve' ?
            'Approved, building on the next pass'
        :   DONE[action]
    showToast(
        `${finding.appId}: ${done.toLowerCase()}`,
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
    return true
}
