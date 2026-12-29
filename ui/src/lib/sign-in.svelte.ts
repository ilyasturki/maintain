import type { SignIn, WayIn } from '../../../src/api/product.ts'
import { Refused, farewell, get, post } from './api.ts'
import { recall, remember } from './kept.ts'
import { Action, loadHome } from './store.svelte.ts'

const EVERY_MS = 2000

const keyOf = (way: string): string => `sign-in:${way}`

// One try at the official sign-in, stopped with the page that asked for it, found again by its reload.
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

    async #before(): Promise<SignIn | null> {
        const attempt = recall<string | null>(keyOf(this.#way), null)
        if (!attempt) return null
        const at = await get<SignIn>(`/api/ways-in/${attempt}`).catch(
            (error: unknown) => {
                if (error instanceof Refused) return null
                throw error
            },
        )
        return at?.step === 'failed' ? null : at
    }

    begin = (anew: boolean): Promise<boolean> =>
        this.act.run(async () => {
            this.at = null
            const at =
                (anew ? null : await this.#before())
                ?? (await post<'/api/ways-in/start'>(
                    '/api/ways-in/start',
                    { way: this.#way },
                    45,
                ))
            if (this.#left) return farewell(`/api/ways-in/${at.attempt}/stop`)
            remember(keyOf(this.#way), at.attempt)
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
            remember(keyOf(this.#way), null)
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

    stop = (): void => {
        if (this.#left) return
        this.#end()
        remember(keyOf(this.#way), null)
        if (this.at) farewell(`/api/ways-in/${this.at.attempt}/stop`)
    }

    // The page goes: closed, or back at once if it is reloaded.
    leave = (): void => {
        if (this.#left) return
        this.#end()
        if (this.at) farewell(`/api/ways-in/${this.at.attempt}/leave`)
    }
}
