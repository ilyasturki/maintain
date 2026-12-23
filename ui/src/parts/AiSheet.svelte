<script lang="ts">
    import type { Home } from '../../../src/api/product.ts'
    import { post } from '../lib/api.ts'
    import { Engines } from '../lib/engines.svelte.ts'
    import { Action, putHome, store } from '../lib/store.svelte.ts'
    import {
        at,
        capital,
        engineName,
        planName,
        stop,
        usd,
    } from '../lib/words.ts'
    import Command from './Command.svelte'
    import Sheet from './Sheet.svelte'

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
    let asked = $state(false)

    let reached = $derived(
        ai.usedPercent !== null && ai.usedPercent >= ai.stopAtPercent,
    )
</script>

<Sheet
    title={ai.connected ? `${engineName(ai)}, ${planName(ai)}` : engineName(ai)}
>
    {#if ai.problem}
        <p>{stop(ai.problem.sentence)}</p>
        {#if ai.problem.command}
            <p class="q gap">Run this in a terminal, then come back here:</p>
            <Command command={ai.problem.command} />
        {/if}
    {:else}
        {#if ai.account}<p class="q account">{ai.account}</p>{/if}
        {#if ai.note}<p class="q account">{stop(ai.note)}</p>{/if}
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
        <form class="field daily" onsubmit={setDaily}>
            <input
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
        <p class="q small">Move the mark to change it.</p>
        {#if ai.resetsAt}
            <p class="q gap">
                Your week starts over {at(ai.resetsAt, store.now)}.
            </p>
        {/if}
    {/if}
    {#if moving.error}
        <p class="wrong gap" role="alert">{stop(moving.error)}</p>
    {/if}
    {#if other}
        <div class="all">
            <p>
                {other.connected ?
                    `${engineName(other)} is ready too, on ${planName(other)}.`
                : other.installed ?
                    `${engineName(other)} can do the work instead.`
                :   `${engineName(other)} can do the work instead, once it is installed on this computer.`}
            </p>
            {#if asked && !other.connected && other.problem}
                <p class="q">
                    {stop(other.problem.sentence)}
                    {other.problem.command ?
                        'Run this in a terminal. This page sees it by itself.'
                    :   ''}
                </p>
                {#if other.problem.command}
                    <Command command={other.problem.command} />
                {/if}
            {:else}
                <button
                    class="btn"
                    disabled={engines.choosing.busy}
                    onclick={() =>
                        other?.connected ?
                            engines.use(other.engine)
                        :   (asked = true)}
                >
                    Use {engineName(other)}
                </button>
            {/if}
            {#if engines.choosing.error}
                <p class="wrong" role="alert">{stop(engines.choosing.error)}</p>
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
</Sheet>

<style>
    .account {
        margin-bottom: 12px;
        overflow-wrap: anywhere;
    }
    .gap {
        margin: 12px 0 8px;
    }
    .daily {
        margin-top: 10px;
    }
    .gauge {
        position: relative;
        height: 44px;
        margin: 0 0 -2px;
    }
    .gauge::before,
    .gauge i {
        content: '';
        position: absolute;
        top: 19px;
        left: 0;
        height: 6px;
        border-radius: 3px;
        background: var(--line);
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
        height: 26px;
        border: 7px solid var(--raised);
        border-width: 0 7px;
        background: var(--ink);
        border-radius: 0;
    }
    .gauge input::-moz-range-thumb {
        width: 4px;
        height: 26px;
        border: 7px solid var(--raised);
        border-width: 0 7px;
        background: var(--ink);
        border-radius: 0;
    }
    .all {
        margin-top: 28px;
        padding-top: 20px;
        border-top: 1px solid var(--line);
        display: grid;
        gap: 14px;
        justify-items: start;
    }
</style>
