import type { EngineChoice } from '../../../src/api/product.ts'
import { get, post } from './api.ts'
import { Action, loadHome } from './store.svelte.ts'

const EVERY_MS = 3000

export class Engines {
    list = $state.raw<EngineChoice[] | null>(null)
    readonly choosing = new Action()

    watch(): () => void {
        const read = (): void =>
            void get<EngineChoice[]>('/api/ai').then(
                (list) => (this.list = list),
                () => {},
            )
        read()
        const timer = setInterval(read, EVERY_MS)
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
