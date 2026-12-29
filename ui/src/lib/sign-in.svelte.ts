import type { SignIn, WayIn } from '../../../src/api/product.ts'
import { Refused, farewell, get, post } from './api.ts'
import { Action, loadHome } from './store.svelte.ts'

const EVERY_MS = 2000

// One try at the official sign-in, stopped with the page that asked for it.
export class SigningIn {
    at = $state.raw<SignIn | null>(null)
    readonly act = new Action()
    #left = false
    #timer: ReturnType<typeof setInterval> | undefined

    readonly #way: Exclude<WayIn, 'key'>
    readonly #done: () => void

    constructor(way: Exclude<WayIn, 'key'>, done: () => void) {
        this.#way = way
        this.#done = done
    }

    begin = (): Promise<boolean> =>
        this.act.run(async () => {
            this.at = null
            const at = await post<'/api/ways-in/start'>(
                '/api/ways-in/start',
                { way: this.#way },
                45,
            )
            if (this.#left) return farewell(`/api/ways-in/${at.attempt}/stop`)
            this.at = at
            clearInterval(this.#timer)
            this.#timer = setInterval(() => void this.look(), EVERY_MS)
        })

    async look(): Promise<void> {
        const { at } = this
        if (!at || at.step === 'failed') return
        try {
            const now = await get<SignIn>(`/api/ways-in/${at.attempt}`)
            if (this.#left || this.at?.attempt !== at.attempt) return
            this.at = now
            if (now.step !== 'done') return
            this.#end()
            await loadHome()
            this.#done()
        } catch (error) {
            if (error instanceof Refused && this.at?.attempt === at.attempt)
                this.at = { ...at, step: 'failed', sentence: error.message }
        }
    }

    giveCode = (code: string): Promise<boolean> =>
        this.act.run(async () => {
            if (this.at)
                this.at = await post<'/api/ways-in/:id/code'>(
                    `/api/ways-in/${this.at.attempt}/code`,
                    { code },
                )
        })

    #end(): void {
        this.#left = true
        clearInterval(this.#timer)
    }

    leave = (): void => {
        if (this.#left) return
        this.#end()
        if (this.at) farewell(`/api/ways-in/${this.at.attempt}/stop`)
    }
}
