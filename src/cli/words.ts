import type { EventRecord } from '../api/types.ts'
import type { IntentResult } from '../fix/index.ts'

export function eventLabel(e: EventRecord): string {
    const detail = e.detail
    const name =
        detail && typeof detail === 'object' && !Array.isArray(detail) ?
            detail.name
        :   undefined
    return typeof name === 'string' ? `${e.action} ${name}` : e.action
}

export function actorLabel(e: EventRecord): string {
    const detail = e.detail
    const via =
        detail && typeof detail === 'object' && !Array.isArray(detail) ?
            detail.via
        :   undefined
    return e.actor === 'user' && e.action === 'mode_changed' ?
            `you${typeof via === 'string' ? ` (${via})` : ''}`
        :   e.actor
}

const FIX_WORDS: Record<string, string> = {
    merged: 'fixed and merged',
    proposed: 'fix proposed',
    parked: 'fix parked',
    skipped: 'fix skipped',
    agent_failed: 'fix failed',
    error: 'fix failed',
    needs_you: 'fix waits for you',
}

export function intentText(
    id: string,
    command: string,
    result: IntentResult,
): string {
    const short = id.slice(0, 8)
    const because = result.reason ? `: ${result.reason}` : ''
    if (command !== 'fix' || !result.attempt)
        return `${short}: ${command} ${result.status}${because}`
    if (result.attempt === 'failed_gate')
        return `${short}: fix refused${because}`
    return `${short}: ${FIX_WORDS[result.attempt] ?? 'fix done'}${because}`
}

export function intentExit(command: string, result: IntentResult): number {
    if (command !== 'fix' || !result.attempt)
        return result.status === 'done' ? 0 : 1
    switch (result.attempt) {
        case 'merged':
        case 'proposed':
            return 0
        case 'skipped':
        case 'parked':
        case 'needs_you':
            return 3
        default:
            return 1
    }
}
