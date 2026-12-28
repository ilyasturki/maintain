import type { Change, Project } from '../../../src/api/product.ts'

type Edge = {
    image: string
    width: number
    height: number
    top: number
    bottom: number
}
export type Place = {
    route: string
    phone: { before: Edge; after: Edge } | null
    computer: { before: Edge; after: Edge } | null
}
export type Says = {
    title: string
    body: string
    advice: 'yes' | 'no' | null
    what: string
    ifNo: string
}
export type Pages = {
    phone: string | null
    computer: string | null
    takenAt: string
    address: string
}
export type Tried = {
    at: string
    ok: boolean
    items: { text: string; ok: boolean }[]
}
export type Reply =
    | { kind: 'answer'; text: string }
    | { kind: 'repeat'; text: string; token: string }
    | { kind: 'refused'; text: string }

// What the API is about to give; absent until it does.
export type FullChange = Change & { place?: Place | null; says?: Says | null }
export type FullProject = Project & {
    pages?: Pages | null
    tried?: Tried | null
}
