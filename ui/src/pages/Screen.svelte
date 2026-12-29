<script lang="ts">
    import { onMount, tick, untrack } from 'svelte'
    import { MediaQuery } from 'svelte/reactivity'
    import type { Change, Home } from '../../../src/api/product.ts'
    import { jobOf, tellChange, tellProject } from '../lib/acts.ts'
    import { on, post } from '../lib/api.ts'
    import { outage } from '../lib/headline.ts'
    import { keepApp, recall, remember } from '../lib/kept.ts'
    import { reduced } from '../lib/motion.ts'
    import { type Seen, pageOf, seenOf } from '../lib/place.ts'
    import {
        closeSheet,
        go,
        openSheet,
        replace,
        router,
    } from '../lib/router.svelte.ts'
    import { type Shot, type Slice, shotOf } from '../lib/shots.svelte.ts'
    import {
        Action,
        putHome,
        store,
        wantChange,
        wantProject,
    } from '../lib/store.svelte.ts'
    import { count, headline, moment, stop, wrongIn } from '../lib/words.ts'
    import Page from '../parts/Page.svelte'
    import Strip from '../parts/Strip.svelte'
    import Address from '../sheets/Address.svelte'
    import Ai from '../sheets/Ai.svelte'
    import Apps from '../sheets/Apps.svelte'
    import Ask from '../sheets/Ask.svelte'
    import Done from '../sheets/Done.svelte'
    import GitHub from '../sheets/GitHub.svelte'
    import Folder from '../sheets/Folder.svelte'
    import Help from '../sheets/Help.svelte'
    import How from '../sheets/How.svelte'
    import Job from '../sheets/Job.svelte'
    import Remove from '../sheets/Remove.svelte'
    import Rules from '../sheets/Rules.svelte'
    import Same from '../sheets/Same.svelte'
    import Secrets from '../sheets/Secrets.svelte'
    import Settings from '../sheets/Settings.svelte'
    import Story from '../sheets/Story.svelte'
    import Tell from '../sheets/Tell.svelte'
    import Waiting from '../sheets/Waiting.svelte'
    import Opening from './Opening.svelte'

    type Props = {
        home: Home
        id: string
        // The change the address names, and one run of it.
        asked: string | null
        run: string
        open: string | null
        // Which side it comes from, next to the app that was there.
        from: -1 | 0 | 1
    }
    let { home, id, asked, run, open, from }: Props = $props()

    const NOTE_MS = 12_000
    const REST_MS = 6000
    const LONG_AWAY_DAYS = 14
    const DAY = 24 * 60 * 60_000
    const MOVING = new Set(['working', 'going-online', 'undoing'])

    const wide = new MediaQuery('min-width: 701px')
    const act = new Action()
    // svelte-ignore state_referenced_locally
    const here = id

    $effect(() => wantProject(here))
    onMount(() => keepApp(here))
    let project = $derived(store.projects[here] ?? null)
    let card = $derived(store.card(here))
    let name = $derived(card?.name ?? here)
    let many = $derived(home.apps.length > 1)

    // What was put off, as it was made then: made again, it asks again.
    let later = $state.raw(recall<Record<string, string | null>>('later', {}))
    const putOff = (change: string, made: string | null): void => {
        later = { ...later, [change]: made }
        remember('later', later)
    }
    let needs = $derived(project?.needsYou ?? [])
    let deferred = $derived(
        needs.filter((need) => later[need.changeId] === need.made),
    )
    let next = $derived(needs.find((need) => !deferred.includes(need)) ?? null)
    $effect(() =>
        deferred.length === 1 ? wantChange(deferred[0]!.changeId) : undefined,
    )

    let { status } = $derived(home)
    let paused = $derived(Boolean(project?.pausedAt))
    let wrong = $derived(
        store.lost ?
            outage(store.lost, store.answeredAt, store.now, home.startWith)
        : (
            status.paused
            || (!status.running && !status.dry)
            || ['blocked', 'no-ai', 'limit'].includes(
                status.stoppedBecause ?? '',
            )
        ) ?
            status
        :   null,
    )
    // Nothing a yes would start could go on.
    let halted = $derived(
        status.paused
            || status.stoppedBecause === 'blocked'
            || (!status.running && !status.dry),
    )

    // The change last answered here, watched until it ends.
    const followKey = `follow:${here}`
    let follow = $state(recall<string | null>(followKey, null))
    const watchOver = (change: string | null): void => {
        follow = change
        remember(followKey, change)
    }
    let moving = $derived(follow ?? project?.now?.changeId ?? null)
    $effect(() => (moving ? wantChange(moving) : undefined))
    let followed = $derived(moving ? (store.changes[moving] ?? null) : null)
    let note = $state.raw<{
        text: string
        change: string
        undo: boolean
    } | null>(null)
    let noteTimer: ReturnType<typeof setTimeout> | undefined
    function tell(text: string, change: string, undo = false): void {
        note = { text, change, undo }
        clearTimeout(noteTimer)
        noteTimer = setTimeout(() => (note = null), NOTE_MS)
    }
    onMount(() => () => {
        clearTimeout(noteTimer)
        clearTimeout(restTimer)
    })
    $effect(() => {
        const change = follow ? store.changes[follow] : null
        if (!change || change.id !== follow) return
        if (MOVING.has(change.state) || change.state === 'planned') return
        untrack(() => {
            watchOver(null)
            if (change.state === 'online')
                tell(
                    change.kind === 'repair' ? 'Repaired.' : 'It is online.',
                    change.id,
                    change.canUndo,
                )
            else if (change.state === 'undone')
                tell('Put back as it was.', change.id)
            else if (change.id === stopped)
                tell('Stopped. Nothing changed.', change.id)
            else if (change.state === 'refused')
                tell('Nothing was changed.', change.id)
        })
    })

    let stopped = ''
    let resting = $state(false)
    let restTimer: ReturnType<typeof setTimeout> | undefined
    function rest(): void {
        resting = true
        clearTimeout(restTimer)
        restTimer = setTimeout(() => (resting = false), REST_MS)
    }
    let stoppable = $derived(Boolean(follow && followed?.canStop))

    // Something that does not open now, and is being repaired.
    let broken = $derived.by((): Change | null => {
        const now = project?.now?.changeId
        const change = now ? store.changes[now] : null
        return (
                change?.kind === 'repair'
                    && project?.tried?.ok === false
                    && later[change.id] !== change.made
            ) ?
                change
            :   null
    })

    // Closed until the address moves, even back to the same change.
    let closedAt = $state.raw<typeof router.route | null>(null)
    let shut = $derived(closedAt === router.route)
    let calls = $derived(
        asked ?
            shut ? null
            :   asked
        : store.lost || halted || paused || resting || stoppable ? null
        : (next?.changeId ?? broken?.id ?? null),
    )
    // Nothing opens behind a sheet.
    let opened = $state<string | null>(null)
    $effect.pre(() => {
        if (!open || asked) opened = calls
    })
    $effect(() => (opened ? wantChange(opened) : undefined))

    let shown = $state.raw<{ change: Change; seen: Seen | null } | null>(null)
    $effect.pre(() => {
        const change = opened ? store.changes[opened] : null
        const seen = change ? seenOf(change, wide.current) : undefined
        untrack(() => {
            if (change && seen !== undefined) shown = { change, seen }
            else if (shown?.change.id !== opened) shown = null
        })
    })
    let need = $derived(
        needs.find(({ changeId }) => changeId === shown?.change.id)
            ?? project?.ideas.find(
                ({ changeId }) => changeId === shown?.change.id,
            )
            ?? null,
    )

    // The page as it will be, until its next picture shows it.
    type Landed = { change: string; slice: Slice; base: string | null }
    let landed = $state.raw<Landed | null>(null)
    let base = $derived(project ? pageOf(project, wide.current) : null)
    let after = $derived(
        (
            landed
                && landed.base === base
                && !['ready', 'failed', 'tried', 'refused'].includes(
                    store.changes[landed.change]?.state ?? '',
                )
        ) ?
            landed.slice
        :   null,
    )
    let shot = $derived.by((): Shot | null | undefined =>
        !project ? undefined : (after?.shot ?? shotOf(base)),
    )
    let holding = $derived(
        shot === undefined
            || (asked !== null && !shut && !shown && !store.missing[asked]),
    )
    // Only the first look waits; what comes later is slid in.
    let ready = $state(false)
    $effect(() => {
        if (!holding) ready = true
    })
    let kept = $state.raw<Shot | null>(null)
    $effect.pre(() => {
        if (shot !== undefined) kept = shot
    })

    function close(how: 'later' | 'done' | 'up'): void {
        if (!shown) return
        const { change, seen } = shown
        if (how === 'later') putOff(change.id, change.made)
        else {
            if (how === 'up' && seen)
                landed = { change: change.id, slice: seen.other, base }
            watchOver(change.id)
            rest()
        }
        if (asked) {
            closedAt = router.route
            replace(`#/apps/${on(here)}`)
        }
    }
    const halt = (change: Change): void =>
        void act.run(async () => {
            putOff(change.id, change.made)
            watchOver(change.id)
            stopped = change.id
            await tellChange(change.id, 'stop', null)
        })
    const start = (): void =>
        void act.run(async () => {
            if (status.paused)
                putHome(
                    await post<'/api/home/resume'>('/api/home/resume', null),
                )
            else if (project?.focus)
                await tellProject(here, 'start', {
                    focus: jobOf(here).value ?? project.focus,
                })
        })
    const see = (): void => {
        if (deferred.length > 1) return openSheet('waiting')
        const { [deferred[0]?.changeId ?? '']: _, ...others } = later
        later = others
        remember('later', later)
        resting = false
    }

    let elsewhere = $derived(
        home.apps.find(
            (app) =>
                app.id !== here
                && app.state !== 'paused'
                && home.needsYou.some(
                    ({ projectId, same }) =>
                        projectId === app.id
                        || same.some((each) => each.projectId === app.id),
                ),
        ),
    )

    type Said = {
        text: string
        // What the words open, when they can be pressed.
        to?: () => void
        press?: { label: string; act: () => void; off?: boolean }
    }
    const sheet = (which: string) => (): void => openSheet(which)
    const seeing = (text: string, which: string): Said => ({
        text,
        to: sheet('done'),
        press: { label: 'See', act: sheet(which) },
    })
    const motion = (change: Change): Said => ({
        text:
            change.stopping ? 'Being stopped.'
            : change.state === 'going-online' ? 'Going online.'
            : change.state === 'undoing' ? 'Being put back.'
            : change.state === 'planned' ? 'It will be made soon.'
            : change.kind === 'repair' ? 'Being repaired.'
            : 'Being made.',
        to: () => go(`#/changes/${on(change.id)}`),
        press:
            change.canStop && !change.stopping ?
                { label: 'Stop', act: () => halt(change), off: act.busy }
            :   undefined,
    })
    const waitingFor = (all: typeof needs): string => {
        const first = store.changes[all[0]?.changeId ?? '']
        return (
            all.length > 1 ? `${count(all.length, 'thing')} wait for you.`
            : all[0]?.type === 'failure' && first?.kind === 'repair' ?
                (
                    all[0].stopped
                    || project?.trouble
                    || project?.tried?.ok === false
                ) ?
                    'Still broken. It needs a person.'
                :   'A repair didn’t work. It needs a person.'
            : all[0]?.question ? 'A question waits for you.'
            : first?.kind === 'update' && all[0]?.type === 'ready' ?
                'An update waits for you.'
            : first ? headline(first)
            : 'One thing waits for you.'
        )
    }
    let said = $derived.by((): Said => {
        if (act.error) return { text: stop(act.error) }
        if (wrong)
            return !store.lost && status.running && status.paused ?
                    {
                        text: 'Everything is paused.',
                        to: sheet('done'),
                        press: { label: 'Start', act: start, off: act.busy },
                    }
                :   seeing(wrong.head, 'done')
        if (paused)
            return {
                text: 'Paused. Nobody is watching it.',
                to: sheet('done'),
                press: { label: 'Start', act: start, off: act.busy },
            }
        if (project && !project.focus)
            return {
                text: 'Nobody looks after it yet.',
                to: sheet('done'),
                press: { label: 'Start', act: sheet('job') },
            }
        if (note) {
            const { text, change, undo } = note
            const to = (): void => go(`#/changes/${on(change)}`)
            return {
                text,
                to,
                press: undo ? { label: 'Undo', act: to } : undefined,
            }
        }
        if (follow && followed) return motion(followed)
        if (project?.needsSetting)
            return seeing('It cannot start: something is missing.', 'setting')
        if (deferred.length > 0)
            return {
                text: waitingFor(deferred),
                to: sheet('done'),
                press: { label: 'See', act: see },
            }
        if (project?.trouble) return seeing('It does not work.', 'done')
        if (project?.risk) return seeing('Something online is at risk.', 'done')
        if (project?.folder)
            return seeing('Your folder is behind what is online.', 'folder')
        const tried = project?.tried
        if (elsewhere && tried?.ok !== false) {
            const { id: other, name: called } = elsewhere
            return {
                text: `${called} has a question`,
                to: () => go(`#/apps/${on(other)}`),
            }
        }
        if (followed && MOVING.has(followed.state)) return motion(followed)
        if (status.dry)
            return {
                text: 'Dry run. Nothing here changes anything.',
                to: sheet('done'),
            }
        if (status.stoppedBecause === 'spent')
            return { text: stop(status.line ?? ''), to: sheet('done') }
        return {
            text:
                tried?.ok ?
                    `Everything works. Checked at ${moment(tried.at, store.now)}`
                : tried ? wrongIn(tried)
                : 'Nothing needs you.',
            to: sheet('done'),
        }
    })

    let height = $state(0)
    let lifted = $state(0)
    let sheetName = $derived(run ? 'run' : open)
    let gone = $derived(shown !== null && !sheetName)
    let room = $derived(
        gone ? { top: 0, bottom: 0 }
        : wide.current ? { top: height, bottom: 0 }
        : { top: 0, bottom: height },
    )
    const lower = (): void => {
        if (run && asked) replace(`#/changes/${on(asked)}`)
        else closeSheet()
    }

    const days = $derived(
        Math.floor((store.now - Date.parse(home.doneSince)) / DAY),
    )

    let stage = $state<HTMLElement>()
    const scrollKey = `scroll:${here}`
    onMount(() => {
        const keep = (): void => {
            if (ready && !shown && !sheetName) remember(scrollKey, scrollY)
        }
        addEventListener('scrollend', keep)
        return () => removeEventListener('scrollend', keep)
    })
    $effect(() => {
        if (!ready) return
        untrack(() => {
            if (
                !open
                && !asked
                && days >= LONG_AWAY_DAYS
                && home.needsYou.length === 0
                && !wrong
                && !recall('greeted', false)
            )
                openSheet('away')
            remember('greeted', true)
            if (shown) return
            void tick().then(() => scrollTo(0, recall(scrollKey, 0)))
            if (from !== 0 && !reduced.matches)
                stage?.animate(
                    [
                        { transform: `translateX(${from * 100}%)` },
                        { transform: 'none' },
                    ],
                    {
                        duration: 420,
                        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
                    },
                )
        })
    })
</script>

{#snippet bar()}
    <p class="said" role="status">
        {#if said.to}
            <button class="tap" onclick={said.to}>{said.text}</button>
        {:else}
            {said.text}
        {/if}
    </p>
    {#if said.press}
        <button class="btn" disabled={said.press.off} onclick={said.press.act}>
            {said.press.label}
        </button>
    {:else if many}
        <button class="btn" onclick={sheet('apps')}>Apps</button>
    {/if}
    {#if !paused && !store.lost && project?.focus}
        <button class="btn" onclick={sheet('ask')}>Ask</button>
    {/if}
{/snippet}

{#snippet content()}
    {#if run && asked}
        <Story id={asked} {run} />
    {:else if open === 'apps'}
        <Apps {home} at={here} />
    {:else if open === 'ai'}
        <Ai {home} />
    {:else if open === 'github'}
        <GitHub />
    {:else if open === 'how'}
        <How {home} />
    {:else if open === 'tell' || open === 'offer'}
        {#key open}<Tell offer={open === 'offer'} close={lower} />{/key}
    {:else if open === 'waiting'}
        <Waiting {home} own={needs} />
    {:else if open?.startsWith('same-')}
        <Same
            id={open.slice(5)}
            needs={[...needs, ...home.needsYou]}
            close={lower}
        />
    {:else if open === 'help' && shown}
        <Help change={shown.change} />
    {:else if open === 'done' || open === 'away' || !project}
        <Done
            {home}
            {project}
            {name}
            {wrong}
            {elsewhere}
            away={open === 'away' ? days : null}
        />
    {:else if open === 'ask'}
        <Ask
            {project}
            begun={(change) => {
                watchOver(change)
                rest()
                lower()
            }}
        />
    {:else if open === 'settings'}
        <Settings {home} {project} paused={lower} />
    {:else if open === 'job'}
        <Job {project} />
    {:else if open === 'rules'}
        <Rules {project} />
    {:else if open === 'address'}
        <Address {project} close={lower} />
    {:else if open === 'secrets'}
        <Secrets {project} close={lower} />
    {:else if open === 'setting'}
        <Secrets {project} lacking close={lower} />
    {:else if open === 'folder'}
        <Folder {project} />
    {:else if open === 'remove'}
        <Remove {project} close={lower} />
    {/if}
{/snippet}

{#if ready}
    <main
        bind:this={stage}
        inert={sheetName !== null}
        style:transform={sheetName ?
            `translateY(${
                wide.current ? lifted
                : kept ? -lifted
                : 0
            }px)`
        :   undefined}
    >
        {#if shown}
            <p class="sr">{name}</p>
        {:else}
            <h1 class="sr">{name}</h1>
        {/if}
        <Page
            {name}
            url={project?.url ?? null}
            unseen={project?.drawn}
            shot={kept}
            band={shown && {
                key: shown.change.id,
                at: shown.seen?.now ?? null,
            }}
            landed={after}
            {room}
        >
            {#if shown}
                <Opening
                    change={shown.change}
                    {need}
                    {name}
                    other={shown.seen?.other ?? null}
                    waiting={needs.length}
                    {close}
                />
            {/if}
        </Page>
    </main>
    <Strip
        {gone}
        open={sheetName}
        {bar}
        sheet={content}
        close={lower}
        bind:height
        bind:lifted
    />
{/if}

<style>
    main {
        transition: transform 0.5s var(--slide);
    }
    .said {
        flex: 1;
        min-width: 0;
        font-weight: 500;
        line-height: 1.2;
        padding-top: 3px;
        text-wrap: balance;
    }
    .said .tap {
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        overflow: hidden;
        text-decoration-thickness: 1.5px;
    }
</style>
