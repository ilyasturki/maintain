<script lang="ts">
    import { onMount } from 'svelte'
    import type { Home, WayIn as Way } from '../../../src/api/product.ts'
    import { post } from '../lib/api.ts'
    import { Engines } from '../lib/engines.svelte.ts'
    import { recall, remember } from '../lib/kept.ts'
    import { Action, loadHome, putHome, store } from '../lib/store.svelte.ts'
    import {
        at,
        capital,
        engineName,
        planName,
        stop,
        usd,
    } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import WayIn from '../parts/WayIn.svelte'

    let { home }: { home: Home } = $props()
    let ai = $derived(home.ai)
    let picked = $state<number | null>(null)
    let share = $derived(picked ?? ai.stopAtPercent)
    const moving = new Action()
    const pausing = new Action()

    const sendStop = async (): Promise<void> => {
        const percent = share
        putHome(await post<'/api/ai/stop'>('/api/ai/stop', { percent }))
        if (share !== percent) await sendStop()
    }
    const setStop = () =>
        moving.run(() => sendStop().finally(() => (picked = null)))
    const capping = new Action()
    let amount = $derived(ai.dailyUsd === null ? '' : String(ai.dailyUsd))
    const setDaily = (event: SubmitEvent) => {
        event.preventDefault()
        const typed = Number(amount.trim().replace(',', '.') || Number.NaN)
        void capping.run(async () =>
            putHome(
                await post<'/api/ai/daily'>('/api/ai/daily', { usd: typed }),
            ),
        )
    }
    const pause = () =>
        pausing.run(async () =>
            putHome(
                home.status.paused ?
                    await post<'/api/home/resume'>('/api/home/resume', null)
                :   await post<'/api/home/pause'>('/api/home/pause', null),
            ),
        )
    const engines = new Engines()
    $effect(() => engines.watch())
    let other = $derived(
        engines.list?.find(({ engine }) => engine !== ai.engine) ?? null,
    )
    const ASKED = 'ai-way'
    let asked = $state(recall<Way | null>(ASKED, null))
    $effect(() => remember(ASKED, asked))
    onMount(() => () => remember(ASKED, null))
    const NAMES: Record<Way, string> = {
        claude: 'Sign in to Claude',
        chatgpt: 'Sign in to ChatGPT',
        key: 'Give a key',
    }
    let mine = $derived<Way>(ai.engine === 'claude' ? 'claude' : 'chatgpt')
    let ways = $derived(
        (engines.ways?.ways ?? [])
            .filter(
                ({ way, connected }) =>
                    way === 'key' || way === mine || !connected,
            )
            .map(({ way }) => way)
            .toSorted((a, b) => Number(b === mine) - Number(a === mine)),
    )
    let paying = $derived<Way | null>(
        !ai.connected ? null
        : ai.billing === 'key' ? 'key'
        : mine,
    )
    const nameOf = (way: Way): string =>
        way !== paying ? NAMES[way]
        : way === 'key' ? 'Give another key'
        : 'Use another account'
    let leaving = $state(false)
    const signingOut = new Action()
    const signOut = () =>
        signingOut.run(async () => {
            await post<'/api/ways-in/sign-out'>(
                '/api/ways-in/sign-out',
                { engine: ai.engine },
                60,
            )
            await Promise.all([loadHome(), engines.read()])
            leaving = false
        })
    const given = (): void => {
        asked = null
        void engines.read().catch(() => {})
    }

    let reached = $derived(
        ai.usedPercent !== null && ai.usedPercent >= ai.stopAtPercent,
    )
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    {ai.connected ? `${engineName(ai)}, ${planName(ai)}` : engineName(ai)}
</h1>
<div class="say">
    {#if ai.problem}
        <p>{stop(ai.problem.sentence)}</p>
        {#if ai.installed && ai.problem.command}
            <p>Run this in a terminal, then come back here:</p>
            <Command command={ai.problem.command} />
        {/if}
    {:else}
        {#if ai.account}<p class="soft">{ai.account}</p>{/if}
        {#if ai.note}<p class="soft">{stop(ai.note)}</p>{/if}
    {/if}
    {#if ai.connected && ai.dailyUsd !== null}
        {@const spent = ai.spentTodayUsd ?? 0}
        <p>{usd(spent)} spent today.</p>
        <div class="gauge">
            <i
                style:width="{Math.min(
                    100,
                    (spent / (ai.dailyUsd || 1)) * 100,
                )}%"
            ></i>
        </div>
        <p>
            {spent >= ai.dailyUsd ?
                `It reached the ${usd(ai.dailyUsd)} it may cost in a day and stopped.`
            :   `It stops for the day at ${usd(ai.dailyUsd)}.`}
        </p>
        <form onsubmit={setDaily}>
            <input
                class="field"
                aria-label="Most it may cost in a day, in dollars"
                inputmode="decimal"
                autocomplete="off"
                enterkeyhint="done"
                bind:value={amount}
            />
            <button class="btn" disabled={capping.busy}>Change limit</button>
        </form>
        {#if capping.error}
            <p class="wrong" role="alert">{stop(capping.error)}</p>
        {/if}
    {:else if ai.connected}
        <p>
            {ai.usedPercent === null ?
                'It has not said yet how much of your plan’s week is used.'
            :   `${Math.round(ai.usedPercent)}% of your plan’s week is used.`}
        </p>
        <div class="gauge">
            <i style:width="{Math.min(100, ai.usedPercent ?? 0)}%"></i>
            <input
                type="range"
                min="0"
                max="100"
                step="5"
                value={share}
                aria-label="Share of the week it may use"
                aria-valuetext="{share}%"
                oninput={(event) =>
                    (picked = Math.max(5, event.currentTarget.valueAsNumber))}
                onchange={setStop}
            />
        </div>
        <p>
            {reached && picked === null ?
                `It stopped at the ${share}% you allow.`
            :   `It stops once ${share}% is used, for all your apps together.`}
        </p>
        <p class="soft">Move the mark to change it.</p>
        {#if ai.resetsAt}
            <p>
                Your week starts over {at(ai.resetsAt, store.now)}.
            </p>
        {/if}
    {/if}
    {#if moving.error}
        <p class="wrong" role="alert">{stop(moving.error)}</p>
    {/if}
    {#if other?.connected}
        <div class="all">
            <p>{engineName(other)} is ready too, on {planName(other)}.</p>
            <button
                class="btn"
                disabled={engines.choosing.busy}
                onclick={() => engines.use(other.engine)}
            >
                Use {engineName(other)}
            </button>
            {#if engines.choosing.error}
                <p class="wrong" role="alert">{stop(engines.choosing.error)}</p>
            {/if}
        </div>
    {/if}
    {#if engines.ways && engines.list && ways.length > 0}
        <div class="all">
            {#if asked}
                {#key asked}
                    <WayIn
                        way={asked}
                        ways={engines.ways}
                        engines={engines.list}
                        done={given}
                    />
                {/key}
                <button class="btn" onclick={() => (asked = null)}>
                    Not now
                </button>
            {:else if leaving && paying}
                <p>
                    {paying === 'key' ? 'Remove this key?'
                    : engines.ways.hosted ? `Sign out of ${engineName(ai)}?`
                    : `Sign out of ${engineName(ai)} on this computer, for every program that uses it?`}
                    The work will wait until something else pays for it.
                </p>
                <div class="btns">
                    <button
                        class="btn main"
                        disabled={signingOut.busy}
                        onclick={signOut}
                    >
                        {paying === 'key' ? 'Remove it' : 'Sign out'}
                    </button>
                    <button class="btn" onclick={() => (leaving = false)}>
                        Keep it
                    </button>
                </div>
                {#if signingOut.error}
                    <p class="wrong" role="alert">{stop(signingOut.error)}</p>
                {/if}
            {:else}
                {#if ai.connected}<p>
                        Something else can pay for the work.
                    </p>{/if}
                <div class="btns">
                    {#each ways as way (way)}
                        <button
                            class="btn"
                            class:main={!ai.connected && way === ways[0]}
                            onclick={() => (asked = way)}
                        >
                            {nameOf(way)}
                        </button>
                    {/each}
                </div>
                {#if paying && ways.includes(paying) && (paying !== 'key' || ai.keyGiven)}
                    <p class="quiet">
                        <button class="tap" onclick={() => (leaving = true)}>
                            {paying === 'key' ? 'Remove the key' : (
                                `Sign out of ${engineName(ai)}`
                            )}
                        </button>
                    </p>
                {/if}
            {/if}
        </div>
    {/if}
    <div class="all">
        <p>
            {home.status.paused ?
                'Everything is paused. Your apps stay online.'
            :   'Stop everything for a while. Your apps stay online.'}
        </p>
        <button class="btn" disabled={pausing.busy} onclick={pause}>
            {home.status.paused ? 'Resume' : 'Pause everything'}
        </button>
        {#if pausing.error}
            <p class="wrong" role="alert">{capital(stop(pausing.error))}</p>
        {/if}
    </div>
</div>

<style>
    .soft {
        color: var(--soft);
        overflow-wrap: anywhere;
    }
    form {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: end;
        gap: 14px;
        max-width: 24em;
        margin: 6px 0 16px;
    }
    .gauge {
        position: relative;
        height: 44px;
        margin-top: 6px;
    }
    .gauge::before,
    .gauge i {
        content: '';
        position: absolute;
        top: 18px;
        left: 0;
        height: 8px;
        background: var(--veil);
    }
    .gauge::before {
        right: 0;
    }
    .gauge i {
        background: var(--ink);
    }
    .gauge input {
        position: absolute;
        left: -9px;
        width: calc(100% + 18px);
        height: 44px;
        appearance: none;
        background: none;
        cursor: ew-resize;
    }
    .gauge input::-webkit-slider-thumb {
        appearance: none;
        width: 18px;
        height: 30px;
        border: 6px solid var(--ground);
        border-width: 0 6px;
        background: var(--ink);
    }
    .gauge input::-moz-range-thumb {
        width: 6px;
        height: 30px;
        border: 6px solid var(--ground);
        border-width: 0 6px;
        border-radius: 0;
        background: var(--ink);
    }
    .all {
        margin-top: 24px;
        padding-top: 6px;
        border-top: 1.5px solid var(--ink);
    }
    .quiet {
        margin-top: 22px;
    }
    .all > .btn {
        margin-top: 14px;
    }
</style>
