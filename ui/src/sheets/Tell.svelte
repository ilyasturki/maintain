<script lang="ts">
    import { onMount } from 'svelte'
    import type { PostRoutes, Telling } from '../../../src/api/product.ts'
    import { get, post } from '../lib/api.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { canBeTold, endpointHere, stopHere, tellHere } from '../lib/tell.ts'
    import { CLOCK, stop } from '../lib/words.ts'

    // `offer` is the one time it is put forward, right after the first app.
    type Props = { offer?: boolean; close: () => void }
    let { offer = false, close }: Props = $props()

    const WAIT_MS = 3000
    const can = canBeTold()
    const act = new Action()
    // Its own, so that a mail being sent does not swallow a choice.
    const saves = new Action()
    let telling = $state.raw<Telling | null>(null)
    let endpoint = $state<string | null>(null)
    let typed = $state('')
    let changing = $state(false)

    const look = async (): Promise<void> => {
        telling = await get<Telling>('/api/push')
    }
    onMount(() => {
        void act.run(async () => {
            endpoint = await endpointHere()
            await look()
        })
    })
    // The address is confirmed from the mail, maybe on another device.
    let waiting = $derived(telling?.mail.waiting === true)
    $effect(() => {
        if (!waiting) return
        const timer = setInterval(() => void look().catch(() => {}), WAIT_MS)
        return () => clearInterval(timer)
    })

    let mail = $derived(telling?.mail)
    let here = $derived(
        endpoint !== null && telling?.devices.includes(endpoint) === true,
    )
    let ways = $derived(
        [
            telling?.devices.length ? 'push' : null,
            mail?.address && !mail.waiting ? 'mail' : null,
        ].filter((way) => way !== null) as Telling['summary']['by'][],
    )
    let by = $derived(
        ways.find((way) => way === telling?.summary.by) ?? ways[0] ?? 'push',
    )

    const turnOn = (): void =>
        void act.run(async () => {
            telling = await tellHere(telling!)
            endpoint = await endpointHere()
            if (offer) close()
        })
    const turnOff = (): void =>
        void act.run(async () => {
            telling = (await stopHere()) ?? telling
        })
    const address = (address: string | null): void =>
        void act.run(async () => {
            telling = await post<'/api/mail'>('/api/mail', { address }, 70)
            typed = ''
            changing = false
        })
    // Each choice waits for the one before, so that none is dropped.
    let saved: Promise<unknown> = Promise.resolve()
    const morning = (body: PostRoutes['/api/summary']['body']): void => {
        saved = saved.then(() =>
            saves.run(async () => {
                telling = await post<'/api/summary'>('/api/summary', body)
            }),
        )
    }
    const send = (event: SubmitEvent): void => {
        event.preventDefault()
        address(typed)
    }
    const hourName = (hour: number): string =>
        CLOCK.twelve ?
            `${hour % 12 || 12} ${hour < 12 ? 'am' : 'pm'}`
        :   `${String(hour).padStart(2, '0')}:00`
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    {offer ? 'It will need your yes now and then.' : 'How should it reach you?'}
</h1>

{#if telling}
    {#if telling.trouble}
        <p class="wrong">
            The last message did not arrive. {stop(telling.trouble)}
        </p>
    {/if}

    {#if here}
        <p class="line">You are told here when something needs you.</p>
        <div class="btns">
            <button class="btn" disabled={act.busy} onclick={turnOff}>
                Stop telling me here
            </button>
        </div>
    {:else if can === 'yes'}
        <div class="btns">
            <button
                class="btn main wide-press"
                disabled={act.busy}
                onclick={turnOn}
            >
                Tell me when something needs me
            </button>
        </div>
    {:else if can === 'iphone'}
        <p class="line">
            To be told on this iPhone: press Share, then Add to Home Screen,
            then open maintain from there.
        </p>
    {/if}

    {#if mail?.offered && (!offer || can === 'no')}
        <h2 class="sub">By mail</h2>
        {#if mail.address && !changing}
            <p class="line">
                {mail.waiting ?
                    `Press the link in the mail sent to ${mail.address}.`
                :   `Mail goes to ${mail.address}.`}
            </p>
            <div class="btns">
                {#if mail.waiting}
                    <button
                        class="btn"
                        disabled={act.busy}
                        onclick={() => address(mail.address)}
                    >
                        Send it again
                    </button>
                    <button class="btn" onclick={() => (changing = true)}>
                        Another address
                    </button>
                {:else}
                    <button
                        class="btn"
                        disabled={act.busy}
                        onclick={() => address(null)}
                    >
                        Stop the mails
                    </button>
                {/if}
            </div>
        {:else}
            <form onsubmit={send}>
                <input
                    class="field"
                    type="email"
                    aria-label="Your mail address"
                    placeholder="Your mail address"
                    autocomplete="email"
                    enterkeyhint="send"
                    required
                    bind:value={typed}
                />
                <div class="btns">
                    <button class="btn" disabled={act.busy}>
                        {act.busy ? 'Sending…' : 'Send me a first mail'}
                    </button>
                </div>
            </form>
        {/if}
    {/if}

    {#if !offer && ways.length > 0}
        <h2 class="sub">Each morning</h2>
        <div class="row1 two morning">
            <label>
                <input
                    type="checkbox"
                    checked={telling.summary.on}
                    onchange={(event) =>
                        morning({ on: event.currentTarget.checked, by })}
                />
                A summary, if something happened
            </label>
            <select
                aria-label="Hour of the summary"
                value={telling.summary.hour}
                onchange={(event) =>
                    morning({ hour: Number(event.currentTarget.value) })}
            >
                {#each { length: 24 }, hour}
                    <option value={hour}>{hourName(hour)}</option>
                {/each}
            </select>
        </div>
        {#if telling.summary.on && ways.length > 1}
            <div role="radiogroup" aria-label="How the summary comes">
                {#each ways as way (way)}
                    <label class="row1 radio">
                        <input
                            type="radio"
                            name="by"
                            checked={by === way}
                            onchange={() => morning({ by: way })}
                        />
                        <span>
                            {way === 'push' ? 'By notification' : 'By mail'}
                        </span>
                    </label>
                {/each}
            </div>
        {/if}
    {/if}
{/if}

{#if act.error ?? saves.error}
    <p class="wrong" role="alert">{stop((act.error ?? saves.error)!)}</p>
{/if}

{#if offer && mail?.offered && can !== 'no'}
    <div class="btns">
        <button class="btn" onclick={() => openSheet('tell')}>
            By mail instead
        </button>
    </div>
{/if}

<style>
    .line {
        margin-top: 16px;
        font-size: 1.25rem;
        line-height: 1.3;
    }
    .wrong {
        overflow-wrap: anywhere;
    }
    .wide-press {
        min-height: 56px;
    }
    .morning {
        align-items: center;
    }
    .morning label {
        display: grid;
        grid-template-columns: 24px 1fr;
        gap: 12px;
        cursor: pointer;
    }
    select {
        min-height: 44px;
        padding: 0 8px;
        border: 1.5px solid var(--ink);
        border-radius: 6px;
        background: transparent;
        font: inherit;
        color: inherit;
        cursor: pointer;
    }
    option {
        background: var(--ground);
    }
    .btns + .btns {
        margin-top: 12px;
    }
</style>
