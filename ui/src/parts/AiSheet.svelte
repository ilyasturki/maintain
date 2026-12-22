<script lang="ts">
    import type { Home } from '../../../src/api/product.ts'
    import { post } from '../lib/api.ts'
    import { Action, putHome, store } from '../lib/store.svelte.ts'
    import { at, capital, engineName, planName, stop } from '../lib/words.ts'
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
    const pause = () =>
        pausing.run(async () =>
            putHome(
                home.status.paused ?
                    await post<'/api/home/resume'>('/api/home/resume', null)
                :   await post<'/api/home/pause'>('/api/home/pause', null),
            ),
        )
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
        {#if ai.usedPercent === null}
            <p>
                {ai.billing === 'key' ?
                    'Every use is paid to the key’s account.'
                :   'It has not said yet how much of this week is used.'}
            </p>
        {:else}
            <p>{Math.round(ai.usedPercent)}% of this week used.</p>
        {/if}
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
                `It reached your limit of ${share}% and stopped.`
            :   `It stops by itself at ${share}%.`}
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
    .gauge {
        position: relative;
        height: 32px;
        margin: 6px 0 4px;
    }
    .gauge::before,
    .gauge i {
        content: '';
        position: absolute;
        top: 13px;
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
        height: 32px;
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
