import type { EngineChoice, WaysIn } from '../../../src/api/product.ts'
import { get, post } from './api.ts'
import { Action, loadHome, store } from './store.svelte.ts'

const EVERY_MS = 3000

export class Engines {
    list = $state.raw<EngineChoice[] | null>(null)
    ways = $state.raw<WaysIn | null>(null)
    error = $state<string | null>(null)
    readonly choosing = new Action()

    async read(): Promise<void> {
        const [list, ways] = await Promise.all([
            get<EngineChoice[]>('/api/ai'),
            get<WaysIn>('/api/ways-in'),
        ])
        this.list = list
        this.ways = ways
        this.error = null
        const ai = store.home?.ai
        const now = list.find((one) => one.engine === ai?.engine)
        if (now && now.connected !== ai?.connected) await loadHome()
    }

    watch(): () => void {
        const look = (): void =>
            void this.read().catch((error: Error) => {
                this.error = error.message
            })
        look()
        const timer = setInterval(look, EVERY_MS)
        return () => clearInterval(timer)
    }

    use(engine: EngineChoice['engine']): Promise<boolean> {
        return this.choosing.run(async () => {
            await post<'/api/ai/engine'>('/api/ai/engine', { engine })
            await Promise.all([loadHome(), this.read()])
        })
    }
}
