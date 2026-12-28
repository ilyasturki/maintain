import type { FullChange, FullProject } from './contract.ts'
import { type Slice, shotOf } from './shots.svelte.ts'

type Edge = { image: string; top: number; bottom: number }

// Where a change is seen, as the page is now and as it was or would be.
export type Seen = { now: Slice; other: Slice }

const DONE = new Set(['online', 'undoing'])

function sliceOf(edge: Edge): Slice | null | undefined {
    const shot = shotOf(edge.image)
    if (!shot) return shot
    const top = Math.max(0, Math.min(edge.top, shot.height - 1))
    const bottom = Math.min(shot.height, Math.max(edge.bottom, top + 1))
    return { shot, top, bottom }
}

// Until the API says the place: the frame it already gives, in shares of the width.
function framed({
    before,
    after,
    spot,
}: FullChange): { before: Edge; after: Edge } | null {
    const shot = shotOf(before)
    if (!before || !after || !spot || !shot) return null
    const top = spot.y * shot.width
    const bottom = top + (spot.width / spot.ratio) * shot.width
    return {
        before: { image: before, top, bottom },
        after: { image: after, top, bottom },
    }
}

// Undefined while the pictures open.
export function seenOf(
    change: FullChange,
    desk: boolean,
): Seen | null | undefined {
    const { place } = change
    const pair =
        place === undefined ? framed(change)
        : desk ? (place?.computer ?? place?.phone)
        : (place?.phone ?? place?.computer)
    if (!pair) return null
    const before = sliceOf(pair.before)
    const after = sliceOf(pair.after)
    if (before === null || after === null) return null
    if (!before || !after) return undefined
    return DONE.has(change.state) ?
            { now: after, other: before }
        :   { now: before, other: after }
}

export function pageOf(project: FullProject, desk: boolean): string | null {
    const { pages, picture } = project
    if (!pages) return picture
    return (
        (desk ?
            (pages.computer ?? pages.phone)
        :   (pages.phone ?? pages.computer)) ?? picture
    )
}
