import type { EngineChoice } from '../../../src/api/product.ts'
import { get, post } from './api.ts'
import { Action, loadHome, store } from './store.svelte.ts'

const EVERY_MS = 3000

export class Engines {
    list = $state.raw<EngineChoice[] | null>(null)
    readonly choosing = new Action()

    watch(): () => void {
        const read = async (): Promise<void> => {
            this.list = await get<EngineChoice[]>('/api/ai')
            const ai = store.home?.ai
            const now = this.list.find((one) => one.engine === ai?.engine)
            if (now && now.connected !== ai?.connected) await loadHome()
        }
        const look = (): void => void read().catch(() => {})
        look()
        const timer = setInterval(look, EVERY_MS)
        return () => clearInterval(timer)
    }

    use(engine: EngineChoice['engine']): Promise<boolean> {
        return this.choosing.run(async () => {
            await post<'/api/ai/engine'>('/api/ai/engine', { engine })
            await Promise.all([
                loadHome(),
                get<EngineChoice[]>('/api/ai').then((l) => (this.list = l)),
            ])
        })
    }
}
