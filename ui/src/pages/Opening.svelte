<script lang="ts">
    import { tick } from 'svelte'
    import type { Change, NeedsYou } from '../../../src/api/product.ts'
    import { tellChange } from '../lib/acts.ts'
    import type { Slice } from '../lib/shots.svelte.ts'
    import { Action, reload, sayYes, store } from '../lib/store.svelte.ts'
    import { on } from '../lib/api.ts'
    import { openSheet, replace } from '../lib/router.svelte.ts'
    import {
        STEPS,
        day,
        headline,
        lasting,
        moment,
        since,
        stop,
    } from '../lib/words.ts'
    import About from '../parts/About.svelte'
    import Band from '../parts/Band.svelte'
    import Live from '../parts/Live.svelte'

    type Props = {
        change: Change
        need: NeedsYou | null
        name: string
        other: Slice | null
        // How many wait for an answer, this one included.
        waiting: number
        // `up` when the piece goes into the page.
        close: (how: 'later' | 'done' | 'up') => void
    }
    let { change, need, name, other, waiting, close }: Props = $props()

    const WEEK = 7 * 24 * 60 * 60_000

    const act = new Action()
    let words = $state('')
    let why = $state('')
    let kept = $state<{ text: string; always: boolean } | null>(null)
    let copied = $state(false)
    let asked = $state(false)

    let { state: stage, says, failure } = $derived(change)
    let idea = $derived(
        stage === 'planned' && (change.idea || need?.type === 'idea'),
    )
    let group = $derived(stage === 'ready' ? (need?.same ?? []) : [])
    let went = $derived(change.delivery?.at ?? change.at)
    let dead = $derived(act.busy || store.lost !== null)

    let trial = $derived(stage === 'ready' ? change.trial : null)

    let does = $derived(
        change.kind === 'repair' || need?.noticed ? 'Repair it'
        : change.kind === 'update' ? 'Update it'
        : 'Add it',
    )

    let assent = $derived(
        group.length > 0 ? `Update all ${group.length + 1}`
        : idea && !need?.noticed ? 'Make it'
        : does,
    )
    let title = $derived.by((): string => {
        switch (stage) {
            case 'question':
                return change.question?.text ?? change.what
            case 'failed':
            case 'tried':
                return `“${change.what}” didn’t work.`
            case 'going-online':
                return 'Going online.'
            case 'undoing':
                return 'Being put back as it was.'
            case 'undone':
                return 'This was undone.'
            case 'refused':
                return 'You turned this down.'
            case 'online':
                return stop(change.what)
            default:
                return headline(change)
        }
    })
    let failed = $derived(
        failure ? `${stop(failure.sentence)} ${failure.next}` : '',
    )
    let body = $derived.by((): string[] => {
        const what = stop(change.what)
        switch (stage) {
            case 'question':
                return [what, failed]
            case 'failed':
            case 'tried':
                return [
                    failed,
                    change.kind === 'repair' && !failure?.retryAt ?
                        'Someone who builds apps can do it: send them this note, it says what was found.'
                    :   '',
                ]
            case 'going-online':
            case 'undoing':
                return [what]
            case 'undone':
                return [what, `${name} does not have this change.`]
            case 'refused':
                return [what, `${name} has not changed.`]
            case 'online':
                return [
                    says.body,
                    failed
                        || (change.delivery?.sentence
                            ?? `Online ${since(change.at, store.now)}`),
                    failed ? '' : (change.delivery?.note ?? ''),
                    change.canUndo ?
                        `You can undo this until ${day(new Date(Date.parse(went) + WEEK).toISOString(), store.now)}`
                    :   '',
                ]
            case 'planned':
                return idea ?
                        [
                            says.body,
                            failed,
                            need?.noticed ?
                                'It was seen while doing something else'
                            :   '',
                        ]
                    :   [change.why, change.next ?? '']
            case 'ready':
                return [
                    says.body,
                    group.length > 0 ? onApps() : '',
                    failed,
                    change.seen ?? '',
                    change.proof ? '' : (
                        'No check could prove this one, so look at it before you say yes'
                    ),
                ]
            default:
                return [change.why]
        }
    })
    function onApps(): string {
        const names = new Set(
            [change, ...group].map(
                ({ projectId }) => store.card(projectId)?.name ?? projectId,
            ),
        )
        return names.size > 1 ?
                `Ready on ${names.size} apps: ${[...names].join(', ')}`
            :   `${group.length + 1} updates like it are ready`
    }
    let advice = $derived(
        stage !== 'ready' || !says.advice ? null
        : says.advice === 'yes' ?
            `Our advice: ${group.length > 0 ? 'say yes' : does.toLowerCase()}.`
        :   'Our advice: leave it as it is.',
    )

    const send = (
        verb: Parameters<typeof tellChange>[1],
        sent: object | null,
        then: 'done' | 'up' | null = null,
    ): void =>
        void act.run(async () => {
            try {
                await tellChange(change.id, verb, sent as never, () => {
                    if (then) close(then)
                })
            } catch (error) {
                // What was refused is not what is there now.
                if (verb === 'online') await reload()
                throw error
            }
        })
    const yes = (): void => {
        if (idea) return send('accept', null, 'done')
        if (group.length === 0)
            return send('online', { made: change.made }, 'up')
        void act.run(async () => {
            await sayYes(
                [{ changeId: change.id, made: change.made }, ...group],
                () => close('up'),
            )
        })
    }
    const answer = (text: string): void =>
        send(
            'answer',
            { questionId: change.question?.id, answer: text },
            'done',
        )
    const refuse = (): void => send('refuse', {}, 'done')
    // Stays on the change, where why can be said.
    const decline = (): void =>
        void act.run(() =>
            tellChange(change.id, 'refuse', {} as never, () =>
                replace(`#/changes/${on(change.id)}`),
            ),
        )
    const sayWhy = (always: boolean): void =>
        void act.run(async () => {
            const text = why.trim()
            if (!text) return
            await tellChange(change.id, 'why', { text, always })
            why = ''
            kept = { text, always }
        })

    const note = (): string =>
        [
            `${name}: ${stop(change.what)}`,
            failure && stop(failure.sentence),
            change.why,
            `Last tried: ${moment(change.at, store.now)}.`,
            change.technical.error,
        ]
            .filter(Boolean)
            .join('\n')
    const copy = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(note())
            copied = true
        } catch {
            openSheet('help')
        }
    }

    let undoable = $derived(stage === 'online' && change.canUndo)
    let no = $derived(
        (stage === 'ready' || idea) && change.kind === 'new' && !need?.noticed ?
            { label: 'No thanks', act: decline }
        :   {
                label:
                    stage === 'ready' || stage === 'question' || idea ?
                        'Not now'
                    : undoable ? 'Keep it'
                    : 'Close',
                act: () => close('later'),
            },
    )
    let main = $derived(
        stage === 'ready' || idea ? { label: assent, act: yes }
        : undoable && other ?
            {
                label: 'Put this back',
                act: () => send('undo', {}, 'up'),
            }
        :   null,
    )
    let piece = $derived(
        other && (stage === 'ready' || stage === 'online') ?
            {
                slice: other,
                label:
                    stage === 'ready' ?
                        `${name}, with this change`
                    :   `${name}, before this change`,
                out: stage === 'online' && !undoable,
            }
        :   null,
    )
    const explain = async (event: MouseEvent): Promise<void> => {
        const say = (event.currentTarget as HTMLElement).closest('.say')
        asked = true
        await tick()
        say?.querySelector<HTMLElement>('input, .ways button')?.focus({
            preventScroll: true,
        })
    }
</script>

{#snippet tryIt(label: string)}
    {#if store.home?.status.dry}
        <button
            class="tap"
            disabled={dead}
            onclick={() => send('try/stop', null)}
        >
            {label}
        </button>
    {:else}
        <button class="tap" form="try" disabled={dead}>{label}</button>
    {/if}
{/snippet}

{#snippet more()}
    {#if group.length > 0}
        <button class="btn" onclick={() => openSheet(`same-${change.id}`)}>
            Choose
        </button>
    {/if}
    {#if stage === 'question'}
        {#each change.question?.options ?? [] as option (option)}
            <button class="btn" disabled={dead} onclick={() => answer(option)}>
                {option}
            </button>
        {/each}
    {:else if stage === 'failed' || stage === 'tried'}
        <button class="btn main" onclick={copy}>
            {copied ? 'Copied' : 'Copy the note'}
        </button>
        <button
            class="btn"
            disabled={dead}
            onclick={() => send('retry', null, 'done')}
        >
            {failure?.retryAt ? 'Try now' : 'Try again'}
        </button>
        <button
            class="btn"
            disabled={dead}
            onclick={() =>
                change.canUndo ? send('undo', {}, 'done') : refuse()}
        >
            {change.canUndo ? 'Put it back as it was' : 'Give up on it'}
        </button>
    {:else if undoable && !other}
        <button
            class="btn main"
            disabled={dead}
            onclick={() => send('undo', {}, 'done')}
        >
            Undo
        </button>
    {:else if stage === 'undone' || stage === 'refused'}
        <button
            class="btn main"
            disabled={dead}
            onclick={() => send('retry', null, 'done')}
        >
            {stage === 'undone' ? 'Do it again' : 'Bring it back'}
        </button>
    {:else if change.canStop && store.alive}
        <button
            class="btn main"
            disabled={dead || change.stopping}
            onclick={() => send('stop', null)}
        >
            {change.stopping ? 'Stopping' : 'Stop'}
        </button>
    {:else if stage === 'planned' && !idea}
        <button class="btn" disabled={dead} onclick={refuse}>
            Don’t do it
        </button>
    {/if}
{/snippet}

<Band
    {title}
    {no}
    yes={main}
    {piece}
    busy={dead}
    error={act.error}
    dry={store.home?.status.dry}
    {more}
>
    {#if asked}
        <About
            {change}
            never={stage === 'ready' && no.label === 'Not now' ? refuse : null}
        />
    {:else}
        <p>
            {body.filter(Boolean).map(stop).join(' ')}
            {#if advice}<b>{advice}</b>{/if}
            {#if change.warning}<b>{stop(change.warning)}</b>{/if}
            <button class="tap" onclick={explain}>What is this?</button>
            {#if trial?.state === 'can'}{@render tryIt('Try it')}{/if}
        </p>
    {/if}
    {#if trial}
        <form
            id="try"
            method="post"
            action="/try/{encodeURIComponent(change.id)}"
            target="_blank"
            rel="noopener"
        ></form>
        {#if trial.state !== 'can'}
            <p role="status">
                {trial.state === 'starting' ? 'Starting it.'
                : trial.state === 'open' ? 'It is open to be tried.'
                : ''}
                {trial.why}
                {#if trial.state === 'open'}
                    <a
                        class="tap"
                        href={trial.url}
                        target="_blank"
                        rel="noopener"
                    >
                        Open it
                    </a>
                {/if}
                {#if trial.state === 'cannot'}
                    {@render tryIt('Try it again')}
                {:else}
                    <button
                        class="tap"
                        disabled={dead}
                        onclick={() => send('try/stop', null)}
                    >
                        Stop trying
                    </button>
                {/if}
            </p>
        {:else if asked}
            <p>{@render tryIt('Try it')}</p>
        {/if}
    {/if}
    {#if stage === 'working'}
        {@const step = STEPS.find(({ id }) => id === change.step)}
        {#if step && store.alive}
            <p role="status">
                {step.name}{change.stepStartedAt ?
                    `, ${lasting(change.stepStartedAt, store.now)}`
                :   ''}.
            </p>
        {/if}
        <Live id={change.id} />
    {/if}
    {#if stage === 'question'}
        <form
            onsubmit={(event) => {
                event.preventDefault()
                if (words.trim()) answer(words.trim())
            }}
        >
            <input
                class="field"
                aria-label="Answer in your own words"
                placeholder={change.question?.options.length ?
                    'Or in your words'
                :   'Your answer'}
                autocomplete="off"
                enterkeyhint="send"
                maxlength="2000"
                bind:value={words}
            />
            {#if words.trim()}
                <button class="btn main" disabled={dead}>Answer</button>
            {/if}
        </form>
    {:else if stage === 'refused'}
        {#if kept}
            <p role="status">
                “{kept.text}” is {kept.always ?
                    `now a rule of ${name}, kept by every change`
                :   'kept for the next try'}.
            </p>
        {/if}
        <form
            onsubmit={(event) => {
                event.preventDefault()
                sayWhy(false)
            }}
        >
            <input
                class="field"
                aria-label="Why not? Only if you like"
                placeholder="Why not? Only if you like"
                autocomplete="off"
                maxlength="300"
                bind:value={why}
            />
            {#if why.trim()}
                <div class="btns">
                    <button class="btn" disabled={dead}>
                        For the next try
                    </button>
                    <button
                        class="btn"
                        type="button"
                        disabled={dead}
                        onclick={() => sayWhy(true)}
                    >
                        Always
                    </button>
                </div>
            {/if}
        </form>
    {/if}
    {#if waiting > 1}
        <p>
            <button class="tap" onclick={() => openSheet('waiting')}>
                {waiting} things wait for you
            </button>
        </p>
    {/if}
</Band>

<style>
    .tap + .tap {
        margin-left: 10px;
    }
    form:not(#try) {
        max-width: 36em;
        margin-top: 10px;
    }
    form > .btn {
        margin-top: 14px;
    }
</style>
