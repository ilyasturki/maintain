import type { Ctx } from './ctx.ts'
import type { RawFinding } from './finding.ts'
import type { App } from './registry.ts'
import type { Watcher } from './types.ts'

export type Known = {
    vulnerable(name: string, version: string): string | null
}

export type Detector = {
    id: string
    watcher: Watcher
    title: string
    // It reports on the folder someone works in, not on the app: it is run there.
    ofFolder?: boolean
    applies(app: App): boolean
    active?(app: App, ctx: Ctx): Promise<boolean>
    run(app: App, ctx: Ctx, known?: Known): Promise<RawFinding[]>
}
