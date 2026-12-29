import type { Change, Project } from '../../../src/api/product.ts'
import { type Slice, shotOf } from './shots.svelte.ts'

type Edge = { image: string; top: number; bottom: number }

// Where a change is seen, as the page is now and as it was or would be.
export type Seen = { now: Slice; other: Slice }

const DONE = new Set(['online', 'undoing'])

const PHONE = 390

function sliceOf(edge: Edge, widest?: number): Slice | null | undefined {
    const shot = shotOf(edge.image)
    if (!shot) return shot
    const top = Math.max(0, Math.min(edge.top, shot.height - 1))
    const bottom = Math.min(shot.height, Math.max(edge.bottom, top + 1))
    return { shot, top, bottom, widest }
}

// Undefined while the pictures open.
export function seenOf(change: Change, desk: boolean): Seen | null | undefined {
    const { place } = change
    const pair =
        desk ?
            (place?.computer ?? place?.phone)
        :   (place?.phone ?? place?.computer)
    if (!pair) return null
    const widest = desk && !place?.computer ? PHONE : undefined
    const before = sliceOf(pair.before, widest)
    const after = sliceOf(pair.after, widest)
    if (before === null || after === null) return null
    if (!before || !after) return undefined
    return DONE.has(change.state) ?
            { now: after, other: before }
        :   { now: before, other: after }
}

export function pageOf(project: Project, desk: boolean): string | null {
    const { pages, picture } = project
    if (!pages) return picture
    return (
        (desk ?
            (pages.computer ?? pages.phone)
        :   (pages.phone ?? pages.computer)) ?? picture
    )
}
