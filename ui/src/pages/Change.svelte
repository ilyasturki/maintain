<script lang="ts">
    import type { LiveEvent, PostRoutes } from '../../../src/api/product.ts'
    import { on, post } from '../lib/api.ts'
    import { openSheet, router } from '../lib/router.svelte.ts'
    import { Action, loadHome, reload, store } from '../lib/store.svelte.ts'
    import {
        STEPS,
        capital,
        lasting,
        moment,
        since,
        stop,
    } from '../lib/words.ts'
    import Back from '../parts/Back.svelte'
    import Glass from '../parts/Glass.svelte'
    import Sheet from '../parts/Sheet.svelte'
    import Technical from '../parts/Technical.svelte'

    let { id }: { id: string } = $props()

    let change = $derived(store.change?.id === id ? store.change : null)
    let app = $derived(change && store.card(change.projectId))
    let name = $derived(app?.name ?? 'your app')
    let stage = $derived(change?.state)
    let making = $derived(stage === 'working' && store.alive)
    let moving = $derived(
        ['working', 'going-online', 'undoing'].includes(stage ?? ''),
    )
    let pair = $derived(Boolean(change?.before && change.after))

    let views = $derived([
        { label: 'Before', picture: change?.before },
        { label: 'After', picture: change?.after },
    ] as const)
    let shape = $state<number | undefined>()

    const act = new Action()
    let words = $state('')

    type ChangePost = Extract<keyof PostRoutes, `/api/changes/${string}`>
    type Verb = ChangePost extends `/api/changes/:id/${infer V}` ? V : never
    const send = (verb: Verb, body: object | null) =>
        act.run(async () => {
            store.change = await post<ChangePost>(
                `/api/changes/${on(id)}/${verb}` as never,
                body as never,
            )
            await loadHome()
        })
    const putOnline = async () => {
        await send('online', { made: change?.made })
        // What was refused is not what is there now.
        if (act.error) await reload()
    }
    let why = $state('')
    let ruled = $state('')
    const sayWhy = async (always: boolean) => {
        const text = why.trim()
        if (!text) return
        await send('why', { text, always })
        if (act.error) return
        if (why.trim() === text) why = ''
        ruled = always ? text : ''
    }
    const show = (picture: HTMLElement): void =>
        picture.parentElement
            ?.querySelector('.mark')
            ?.scrollIntoView({ block: 'center' })
    const answer = (text: string) =>
        send('answer', { questionId: change?.question?.id, answer: text })

    let lines = $state.raw<{ id: number; sentence: string }[]>([])
    $effect(() => {
        if (!making) return
        const kept: { id: number; sentence: string }[] = []
        const source = new EventSource(`/api/changes/${on(id)}/live?after=0`)
        source.addEventListener('message', (message) => {
            const event = JSON.parse(message.data as string) as LiveEvent
            if (['state', 'done', 'step'].includes(event.kind)) return
            if (kept.at(-1)?.sentence === event.sentence) return
            kept.push({ id: event.id, sentence: event.sentence })
            if (kept.length > 5) kept.shift()
            lines = [...kept]
        })
        return () => source.close()
    })

    let stopped = false
    $effect(() => {
        if (change?.stopping) stopped = true
        else if (stopped && change) {
            stopped = false
            document
                .querySelector<HTMLElement>('h1')
                ?.focus({ preventScroll: true })
        }
    })

    let current = $derived(
        STEPS.findIndex(
            (step) => step.id === (change?.step ?? 'understanding'),
        ),
    )
    let steps = $derived(
        (
            change?.step !== 'waiting'
                && (app?.freedom === 'everything'
                    || (app?.freedom === 'small' && change?.kind !== 'new'))
        ) ?
            STEPS.filter((step) => step.id !== 'waiting')
        :   STEPS,
    )
    let headline = $derived.by((): string => {
        if (!change || (store.lost && (moving || change.state === 'planned')))
            return ''
        const now = store.now
        if (change.delivery && change.state !== 'failed')
            return change.delivery.state === 'failed' && change.failure ?
                    stop(change.failure.sentence)
                :   change.delivery.sentence
        switch (change.state) {
            case 'planned':
                return change.next ?? ''
            case 'question':
                return change.question?.text ?? ''
            case 'going-online':
                return 'Going online.'
            case 'online':
                return `Online ${since(change.at, now)}.`
            case 'undoing':
                return `Being undone. ${name} goes back to how it was.`
            case 'undone':
                return `Undone. ${name} does not have this change.`
            case 'refused':
                return `Set aside. ${name} has not changed.`
            case 'failed':
            case 'tried':
                return stop(change.failure?.sentence ?? 'It did not work')
            default:
                return ''
        }
    })
    let trouble = $derived.by((): string => {
        if (!change?.failure) return ''
        const { sentence, next } = change.failure
        const said = headline === stop(sentence) ? '' : stop(sentence)
        return `${said} ${store.lost ? '' : stop(next)}`.trim()
    })
</script>

{#if store.missing && !change}
    <main class="page">
        <Back href="#/" label="All apps" />
        <h1 tabindex="-1">{stop(store.missing)}</h1>
    </main>
{:else if change}
    <main class="page">
        <Back href="#/apps/{on(change.projectId)}" label={name} />
        <div class="change" class:plain={!pair}>
            <div class="intro">
                <h1 tabindex="-1" class:long={change.what.length > 70}>
                    {change.what}
                </h1>
                <p class="why q">{change.why}</p>
            </div>
            {#if pair}
                <div class="pair" class:close={change.spot}>
                    {#each views as { label, picture } (label)}
                        <button onclick={() => openSheet('pictures')}>
                            <Glass
                                {name}
                                picture={picture ?? null}
                                bind:shape
                                spot={change.spot}
                                look="bright"
                                alt="{name}, {label.toLowerCase()} this change"
                            />
                            <span class="small q"><u>{label}</u></span>
                        </button>
                    {/each}
                </div>
            {:else}
                <div class="alone">
                    <Glass
                        {name}
                        picture={change.after ?? app?.picture ?? null}
                        look={making || change.after ? 'bright'
                        : app?.state === 'paused' ? 'closed'
                        : 'clear'}
                        calls={!store.lost
                            && (stage === 'ready' || stage === 'question')}
                    />
                </div>
            {/if}
            <div class="verdict" data-state={change.state}>
                {#if change.state === 'ready'}
                    <p class="proof">
                        {change.proof ?
                            `Checked: ${change.proof.charAt(0).toLowerCase()}${change.proof.slice(1)}`
                        :   'No check could prove this one, so look at it before you say yes.'}
                    </p>
                {:else if change.state === 'working'}
                    <ol class="steps">
                        {#each steps as step (step.id)}
                            {@const place = STEPS.indexOf(step)}
                            <li
                                class:past={place < current}
                                class:current={place === current}
                                aria-current={place === current ? 'step' : (
                                    undefined
                                )}
                            >
                                <span>
                                    {step.name}{#if place < current}<span
                                            class="sr"
                                        >
                                            , done
                                        </span>{/if}
                                </span>
                                {#if place === current && change.stepStartedAt && making}
                                    <span class="small q">
                                        {lasting(
                                            change.stepStartedAt,
                                            store.now,
                                        )}
                                    </span>
                                {/if}
                            </li>
                        {/each}
                    </ol>
                    <ul class="live small q" aria-label="What it is doing">
                        {#each lines as line (line.id)}<li>
                                {line.sentence}
                            </li>{/each}
                    </ul>
                    {#if making}
                        <button
                            class="btn"
                            disabled={act.busy || change.stopping}
                            onclick={() => send('stop', null)}
                        >
                            {change.stopping ? 'Stopping' : 'Stop this change'}
                        </button>
                        {#if act.error}
                            <p class="wrong" role="alert">{stop(act.error)}</p>
                        {/if}
                    {/if}
                {:else}
                    {#if change.state !== 'question' || store.lost}
                        <p role="status">{headline}</p>
                    {/if}
                    {#if change.failure}
                        <p class="q">{trouble}</p>
                    {:else if change.delivery?.note}
                        <p class="q">{stop(change.delivery.note)}</p>
                    {/if}
                    {#if change.state === 'online' && (change.delivery || change.proof)}
                        <p class="q small">
                            {change.delivery ?
                                `${capital(moment(change.delivery.at, store.now))}.`
                            :   ''}
                            {change.proof ?? ''}
                        </p>
                    {/if}
                {/if}

                {#each change.whys as line (line)}
                    <p class="proof">
                        You said: “{line}”. {change.state === 'refused' ?
                            'If you bring it back, the next try is guided by it, then waits for your yes.'
                        :   'It was guided by it.'}
                    </p>
                {/each}
                {#if ruled && change.state === 'refused'}
                    <p class="proof" role="status">
                        “{ruled}” is now a rule of {name}, kept by every change.
                    </p>
                {/if}
                {#if change.state === 'refused' && !store.lost}
                    <form
                        class="whynot"
                        onsubmit={(event) => {
                            event.preventDefault()
                            void sayWhy(false)
                        }}
                    >
                        <label for="whynot">Why not? Only if you like</label>
                        <input
                            id="whynot"
                            class="input"
                            autocomplete="off"
                            maxlength="300"
                            bind:value={why}
                        />
                        <div class="acts">
                            <button class="btn" disabled={act.busy}>
                                For the next try
                            </button>
                            <button
                                class="btn"
                                type="button"
                                disabled={act.busy}
                                onclick={() => sayWhy(true)}
                            >
                                Always
                            </button>
                        </div>
                    </form>
                {/if}
                {#if change.state !== 'working'}
                    {#each change.kept as line (line)}
                        <p class="proof">{line}</p>
                    {/each}
                {/if}
                {#if change.seen && change.state !== 'working'}
                    <p class="proof">{change.seen}</p>
                {/if}
                {#if change.warning}
                    <p class="proof">{change.warning}</p>
                {/if}

                {#if !store.lost && !moving}
                    <div class="decide">
                        {#if change.state === 'question' && change.question}
                            <p class="ask" role="status">{headline}</p>
                            <div class="answers">
                                {#each change.question.options as option (option)}
                                    <button
                                        class="btn call"
                                        disabled={act.busy}
                                        onclick={() => answer(option)}
                                    >
                                        {option}
                                    </button>
                                {/each}
                                <form
                                    class="field"
                                    onsubmit={(event) => {
                                        event.preventDefault()
                                        if (words.trim())
                                            void answer(words.trim())
                                    }}
                                >
                                    <input
                                        aria-label="Answer in your own words"
                                        placeholder="Or in your words"
                                        autocomplete="off"
                                        enterkeyhint="send"
                                        maxlength="2000"
                                        bind:value={words}
                                    />
                                    <button class="btn" disabled={act.busy}>
                                        Answer
                                    </button>
                                </form>
                            </div>
                        {:else if change.state === 'ready'}
                            <div class="acts">
                                <button
                                    class="btn call"
                                    disabled={act.busy}
                                    onclick={putOnline}
                                >
                                    Put it online
                                </button>
                                <button
                                    class="btn"
                                    disabled={act.busy}
                                    onclick={() => send('refuse', {})}
                                >
                                    Not this
                                </button>
                            </div>
                        {:else if change.idea}
                            <div class="acts">
                                <button
                                    class="btn call"
                                    disabled={act.busy}
                                    onclick={() => send('accept', null)}
                                >
                                    {(
                                        store
                                            .needs(change.projectId)
                                            .find(
                                                (need) =>
                                                    need.changeId
                                                    === change?.id,
                                            )?.noticed
                                    ) ?
                                        'Repair it'
                                    :   'Accept'}
                                </button>
                                <button
                                    class="btn"
                                    disabled={act.busy}
                                    onclick={() => send('refuse', {})}
                                >
                                    No
                                </button>
                            </div>
                        {:else if change.state === 'planned'}
                            <div class="acts">
                                <button
                                    class="btn"
                                    disabled={act.busy}
                                    onclick={() => send('refuse', {})}
                                >
                                    Not this
                                </button>
                                <a class="btn solid" href="#/">All apps</a>
                            </div>
                        {:else if change.state === 'online'}
                            <div class="acts">
                                {#if change.canUndo}
                                    <button
                                        class="btn"
                                        disabled={act.busy}
                                        onclick={() => send('undo', {})}
                                    >
                                        Undo
                                    </button>
                                {/if}
                                <a class="btn solid" href="#/">All apps</a>
                            </div>
                        {:else}
                            <div class="acts">
                                {#if change.state === 'failed' || change.state === 'tried'}
                                    <button
                                        class="btn call"
                                        disabled={act.busy}
                                        onclick={() => send('retry', null)}
                                    >
                                        {change.failure?.retryAt ?
                                            'Try now'
                                        :   'Try again'}
                                    </button>
                                    {#if change.canUndo}
                                        <button
                                            class="btn"
                                            disabled={act.busy}
                                            onclick={() => send('undo', {})}
                                        >
                                            Undo
                                        </button>
                                    {:else}
                                        <button
                                            class="btn"
                                            disabled={act.busy}
                                            onclick={() => send('refuse', {})}
                                        >
                                            Not this
                                        </button>
                                    {/if}
                                {:else}
                                    <button
                                        class="btn"
                                        disabled={act.busy}
                                        onclick={() => send('retry', null)}
                                    >
                                        {change.state === 'undone' ?
                                            'Do it again'
                                        :   'Bring it back'}
                                    </button>
                                    <a class="btn solid" href="#/">All apps</a>
                                {/if}
                            </div>
                        {/if}
                        {#if act.error}
                            <p class="wrong" role="alert">{stop(act.error)}</p>
                        {/if}
                        {#if change.state === 'ready' && trouble}
                            <p role="alert">{trouble}</p>
                        {:else if change.state === 'ready' || (change.state === 'online' && !change.canUndo && change.ifItGoesWrong)}
                            <p class="small q">{change.ifItGoesWrong}</p>
                        {/if}
                    </div>
                {/if}
            </div>
            <div class="more"><Technical {change} /></div>
        </div>
    </main>
    {#if pair && router.route.open === 'pictures'}
        <Sheet title="Before and after" wide>
            <div class="large">
                {#each views as { label, picture } (label)}
                    <figure>
                        <span class="shot">
                            <img
                                src={picture}
                                alt="{name}, {label.toLowerCase()} this change"
                                onload={(event) =>
                                    label === 'Before'
                                    && show(event.currentTarget as HTMLElement)}
                            />
                            {#if change.spot}
                                {@const { x, y, width, ratio } = change.spot}
                                <span
                                    class="mark"
                                    style:left="{x * 100}%"
                                    style:width="{width * 100}%"
                                    style:top="{y * 100}cqw"
                                    style:height="{(width / ratio) * 100}cqw"
                                ></span>
                            {/if}
                        </span>
                        <figcaption class="small q">
                            {label}{change.spot ?
                                ', with what changed framed'
                            :   ''}
                        </figcaption>
                    </figure>
                {/each}
            </div>
        </Sheet>
    {/if}
{/if}

<style>
    .page {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        justify-items: start;
        align-content: start;
    }
    .change {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 18px;
        margin-top: 8px;
        width: 100%;
    }
    h1 {
        overflow-wrap: anywhere;
    }
    .long {
        font-size: 1.375rem;
        line-height: 1.25;
    }
    .why {
        margin-top: 8px;
        max-width: 48ch;
        text-wrap: pretty;
    }
    .pair {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
        width: 100%;
        align-items: start;
        --gap: 5px;
    }
    .pair button {
        min-width: 0;
        cursor: zoom-in;
    }
    .pair button > .small {
        display: block;
        padding-top: 12px;
    }
    u {
        text-decoration-color: var(--line);
        text-underline-offset: 5px;
    }
    .large {
        display: grid;
        gap: 20px;
    }
    .shot {
        display: block;
        position: relative;
        overflow: hidden;
        container-type: inline-size;
    }
    .mark {
        position: absolute;
    }
    .mark::after {
        content: '';
        position: absolute;
        inset: -5px;
        border-radius: 2px;
        box-shadow:
            0 0 0 2px oklch(0.2 0.02 260),
            0 0 0 4px oklch(0.98 0 0);
    }
    .large img {
        display: block;
        width: 100%;
        border-radius: 2px;
        box-shadow: 0 0 0 1px var(--line);
    }
    @media (max-width: 999px) {
        .close {
            grid-template-columns: minmax(0, 1fr);
        }
    }
    figcaption {
        padding-top: 8px;
    }
    .alone {
        width: 100%;
        max-width: 300px;
        justify-self: center;
    }
    .verdict {
        display: grid;
        gap: 12px;
        align-content: start;
        text-wrap: pretty;
    }
    .ask {
        font-size: 1.25rem;
        line-height: 1.3;
        font-weight: 500;
    }
    .steps {
        list-style: none;
    }
    .steps li {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 12px;
        padding: 9px 0;
        border-top: 1px solid var(--line);
        color: var(--ink-2);
    }
    .steps li:last-child {
        border-bottom: 1px solid var(--line);
    }
    .steps .past > span:first-child::after {
        content: '';
        display: inline-block;
        width: 5px;
        height: 9px;
        margin-left: 9px;
        border: solid currentColor;
        border-width: 0 1.5px 1.5px 0;
        transform: rotate(45deg) translate(-1px, -1px);
    }
    .steps .current > span:first-child {
        color: var(--ink);
        font-weight: 500;
    }
    .live {
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 4px;
        height: 7.1rem;
        overflow: hidden;
    }
    .live li {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        flex: none;
    }
    .live li:last-child {
        color: var(--ink);
    }
    .decide {
        display: grid;
        gap: 10px;
        position: sticky;
        bottom: 0;
        z-index: 5;
        margin: 0 -24px;
        padding: 14px 24px calc(16px + env(safe-area-inset-bottom));
        background: var(--raised);
        box-shadow: 0 -1px 0 var(--line);
    }
    @media (max-width: 999px) {
        .decide:has(.ask),
        .whynot ~ .decide {
            position: static;
            background: none;
            box-shadow: none;
        }
        .change:has(.ask) .alone {
            order: 1;
        }
        .change:has(.ask) .more {
            order: 2;
        }
    }
    .acts {
        display: flex;
        gap: 10px;
    }
    .acts .btn {
        flex: 1;
    }
    .acts .btn.call {
        flex: 1.6;
    }
    .whynot {
        display: grid;
        gap: 10px;
    }
    .answers {
        display: grid;
        gap: 10px;
    }
    @media (max-width: 999px) {
        .page {
            min-height: calc(100dvh - 58px);
            grid-template-rows: auto 1fr;
            padding-bottom: 0;
        }
        .change {
            align-content: start;
            grid-template-rows: repeat(10, auto) 1fr;
            gap: 0;
        }
        .change > :global(*),
        .verdict > * {
            margin-bottom: 18px;
        }
        .verdict {
            display: contents;
        }
        .proof {
            font-size: 0.875rem;
            line-height: 1.45;
        }
        .change > .more {
            margin-bottom: 8px;
            order: 10;
        }
        .verdict > .decide {
            order: 11;
            grid-row: 11;
            align-self: end;
            margin-bottom: 0;
        }
        .verdict > .decide:has(.ask) {
            order: 0;
            grid-row: auto;
            margin-bottom: 18px;
        }
    }
    @media (min-width: 1000px) {
        .change {
            grid-template-columns: minmax(0, 1fr) 360px;
            column-gap: 72px;
            grid-template-rows: auto auto 1fr;
        }
        .intro {
            grid-column: 2;
            grid-row: 1;
        }
        .pair,
        .alone {
            grid-column: 1;
            grid-row: 1 / span 3;
            gap: 24px;
            max-width: 740px;
            align-self: start;
            justify-self: start;
        }
        .alone {
            max-width: 610px;
        }
        .verdict {
            grid-column: 2;
            grid-row: 2;
            margin-top: 12px;
        }
        .more {
            grid-column: 2;
            grid-row: 3;
        }
        .decide {
            position: static;
            margin: 0;
            padding: 0;
            background: none;
            box-shadow: none;
        }
        .large {
            grid-template-columns: 1fr 1fr;
        }
    }
    @media (max-height: 480px) {
        .decide {
            position: static;
        }
    }
</style>
