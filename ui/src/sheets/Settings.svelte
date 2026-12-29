<script lang="ts">
    import { onMount } from 'svelte'
    import type { GitHub, Home, Project } from '../../../src/api/product.ts'
    import { freedomOf, jobOf, tellProject } from '../lib/acts.ts'
    import { get, on } from '../lib/api.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { begin } from '../lib/say.ts'
    import { Action, store } from '../lib/store.svelte.ts'
    import { canBeTold, lookTelling } from '../lib/tell.ts'
    import {
        FREEDOMS,
        JOBS,
        count,
        engineName,
        hostOf,
        stop,
    } from '../lib/words.ts'

    type Props = { home: Home; project: Project; paused: () => void }
    let { home, project, paused }: Props = $props()

    let github = $state.raw<GitHub | null>(null)
    $effect(
        () =>
            void get<GitHub>('/api/github')
                .then((answer) => (github = answer))
                .catch(() => {}),
    )
    const act = new Action()
    // svelte-ignore state_referenced_locally
    const choice = freedomOf(project.id)
    // svelte-ignore state_referenced_locally
    const job = jobOf(project.id)
    let freedom = $derived(choice.value)
    let { telling } = $derived(store)
    onMount(() => {
        void lookTelling().catch(() => {})
        return () => (choice.error = null)
    })
    let reached = $derived.by((): string => {
        if (!telling) return ''
        const { devices, mail } = telling
        const mailed = mail.address !== null && !mail.waiting
        return (
            devices.length > 0 && mailed ? 'Both'
            : devices.length > 0 ? 'Notification'
            : mailed ? 'Mail'
            : 'Not yet'
        )
    })
    let { id, name, unproven } = $derived(project)
    const pause = (): void =>
        void act.run(async () => {
            await tellProject(id, 'pause', null)
            paused()
        })
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    What may it change without asking you?
</h1>
<div class="list" role="radiogroup" aria-labelledby="sheet-title">
    {#each FREEDOMS as one (one.id)}
        <label class="row1 radio">
            <input
                type="radio"
                name="freedom"
                value={one.id}
                checked={freedom === one.id}
                onchange={() => choice.pick(one.id)}
            />
            <span>{one.name}<small>{one.line}</small></span>
        </label>
    {/each}
</div>
{#if unproven && freedom !== 'ask'}
    <div class="say">
        <p>
            {name} has no checks of its own{(
                freedom === 'everything' && unproven.opens
            ) ?
                ': a change goes online once its page opens, neither empty nor in error, and no text is seen to become unreadable on a computer’s screen. Its looks are not judged beyond that.'
            : unproven.opens ? ', so its changes still wait for your yes.'
            : ' and is not seen to open, so its changes still wait for your yes.'}
        </p>
        {#if unproven.asked}
            <a class="tap" href="#/changes/{on(unproven.asked)}">
                Follow the checks being added
            </a>
        {:else}
            {@const { ask } = unproven}
            <div class="btns">
                <button
                    class="btn"
                    disabled={act.busy}
                    onclick={() => act.run(() => begin(id, { text: ask }))}
                >
                    Add checks first
                </button>
            </div>
        {/if}
    </div>
{/if}
{#each [choice, act] as { error }}
    {#if error}<p class="wrong" role="alert">{stop(error)}</p>{/if}
{/each}

<h2 class="sub">The rest</h2>
{#snippet row(open: string, label: string, value: string)}
    <button class="row1 two" onclick={() => openSheet(open)}>
        <u>{label}</u><span>{value}</span>
    </button>
{/snippet}
{@render row(
    'job',
    'Its job',
    JOBS.find(({ id }) => id === (job.value ?? project.focus))?.name
        ?? 'None yet',
)}
{@render row(
    'rules',
    'What it must never do',
    project.rules.length ? count(project.rules.length, 'rule') : 'No rule',
)}
{@render row(
    'address',
    'Its web address',
    project.url ? hostOf(project.url) : 'Not given',
)}
{#if project.settings.length > 0}
    {@render row(
        'secrets',
        'What it needs to start',
        String(project.settings.length),
    )}
{/if}
{#if canBeTold() !== 'no' || telling?.mail.offered}
    {@render row('tell', 'How it tells you', reached)}
{/if}
{@render row('ai', 'Who does the work', engineName(home.ai))}
{#if github?.canConnect}
    {@render row(
        'github',
        'GitHub',
        github.state === 'connected' ? 'Connected' : 'Not connected',
    )}
{/if}
{@render row('how', 'How it works', '')}

<div class="btns">
    {#if project.focus && !project.pausedAt}
        <button
            class="btn"
            disabled={act.busy || choice.busy || job.busy}
            onclick={pause}
        >
            Pause {name}
        </button>
    {/if}
    {#if home.apps.length === 1}
        <a class="btn" href="#/start/app">Add an app</a>
    {/if}
    <button class="btn" onclick={() => openSheet('remove')}>
        Remove {name}
    </button>
</div>

<style>
    .list {
        margin-top: 16px;
    }
    .row1 span {
        text-align: right;
    }
    .row1.radio span {
        text-align: left;
    }
    .btns {
        margin-top: 26px;
    }
</style>
