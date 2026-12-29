<script lang="ts">
    import type {
        ChangeSummary,
        Headline,
        Home,
        Project,
        ProjectCard,
    } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { store } from '../lib/store.svelte.ts'
    import { ENDED, count, day, stop, waitsAs, wrongIn } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import Resume from '../parts/Resume.svelte'

    type Props = {
        home: Home
        project: Project | null
        name: string
        // What stops everything, or this app; null when nothing does.
        wrong: Headline | null
        // Another app that waits for an answer.
        elsewhere?: ProjectCard
        // Days since the last visit, for who comes back after long.
        away?: number | null
    }
    let { home, project, name, wrong, elsewhere, away = null }: Props = $props()

    const FEW = 12
    let all = $state(false)

    let needs = $derived(project?.needsYou ?? [])
    let tried = $derived(project?.tried ?? null)
    let setting = $derived(away ? null : (project?.needsSetting ?? null))
    let folder = $derived(away ? null : (project?.folder ?? null))
    let done = $derived(away ? home.done : (project?.done ?? []))
    let many = $derived(home.apps.length > 1)
    let unwell = $derived(
        away ?
            home.apps.filter(
                (app) =>
                    app.id !== project?.id
                    && app.id !== elsewhere?.id
                    && app.state !== 'paused'
                    && (app.checked === false
                        || (app.state === 'resting' && !app.quiet)),
            )
        :   [],
    )
    let allWell = $derived(home.apps.every((app) => app.quiet && app.checked))
    let head = $derived(
        wrong ? wrong.head
        : away ?
            `${count(away, 'day')} away${allWell ? ', and all is well' : ''}.`
        : needs.length > 0 ?
            `${count(needs.length, 'thing')} ${needs.length === 1 ? 'waits' : 'wait'} for you.`
        : project?.pausedAt ? 'Paused. Nobody is watching it.'
        : project && !project.focus ? 'Nobody looks after it yet.'
        : project?.needsSetting ? 'It cannot start: something is missing.'
        : project?.trouble ? 'It does not work.'
        : project?.risk ? stop(project.risk)
        : project?.folder ? 'Your folder is behind what is online.'
        : tried?.ok ? 'Everything works.'
        : tried ? wrongIn(tried)
        : elsewhere ? 'Nothing needs you here.'
        : 'Nothing needs you.',
    )
    const ending = (change: ChangeSummary): string | null =>
        change.failure?.sentence ?? ENDED[change.state] ?? null
</script>

<h1 id="sheet-title" class="big" tabindex="-1">{head}</h1>
<div class="say">
    {#if wrong?.line}<p>{wrong.line}</p>{/if}
    {#if wrong?.command}<Command command={wrong.command} />{/if}
    {#if !store.lost && home.status.stoppedBecause === 'no-ai'}
        <div class="btns">
            <button class="btn main" onclick={() => openSheet('ai')}>
                See your AI
            </button>
        </div>
    {/if}
    {#if !store.lost && home.status.running && home.status.paused}
        <div class="btns"><Resume /></div>
    {/if}
    {#if !wrong && home.status.stoppedBecause === 'spent'}
        <p>{stop(home.status.line ?? '')}</p>
    {/if}
    {#if !wrong && project?.trouble}
        <p>{stop(project.trouble)}</p>
    {:else if !wrong && !away && !tried && !setting && project?.says}
        <p>{project.says}</p>
    {/if}
    {#if !away}
        {#each project?.notes ?? [] as note (note)}<p>{note}</p>{/each}
    {/if}
</div>
{#if needs.length > 0 || setting || folder || elsewhere || unwell.length > 0}
    <h2 class="sub">Waiting for you</h2>
    {#each needs.slice(0, 3) as need (need.changeId)}
        <a class="row1 one" href="#/changes/{on(need.changeId)}">
            <span>
                <u>{need.question?.text ?? need.what}</u>
                {#if need.type === 'failure'}<small>{waitsAs(need)}</small>{/if}
            </span>
        </a>
    {/each}
    {#if needs.length > 3}
        <button class="row1 one" onclick={() => openSheet('waiting')}>
            <u>See all {needs.length}</u>
        </button>
    {/if}
    {#if setting}
        <button class="row1 one" onclick={() => openSheet('setting')}>
            <u>Give it {setting}</u>
        </button>
    {/if}
    {#if folder}
        <button class="row1 one" onclick={() => openSheet('folder')}>
            <u>Bring your folder up to date</u>
        </button>
    {/if}
    {#if elsewhere}
        <a class="row1 one" href="#/apps/{on(elsewhere.id)}">
            <u>{elsewhere.name} has a question</u>
        </a>
    {/if}
    {#each unwell as app (app.id)}
        <a class="row1 one" href="#/apps/{on(app.id)}">
            <span>
                <u>{app.name}</u>
                <small>
                    {app.checked === false ?
                        'Its last check failed'
                    :   stop(app.line)}
                </small>
            </span>
        </a>
    {/each}
{/if}

{#if tried && (!away || !tried.ok)}
    {#if away && many}<h2 class="sub">{name}</h2>{/if}
    <ul class="lines">
        {#each tried.items as { text, ok } (text)}
            <li class:no={!ok}>
                {#if !ok}<span class="sr">Did not work:</span>{/if}
                {text}
            </li>
        {/each}
    </ul>
{/if}

{#if !away && project && (project.now?.changeId || project.coming.length > 0)}
    <h2 class="sub">Coming next</h2>
    {#if project.now?.changeId}
        <a class="row1" href="#/changes/{on(project.now.changeId)}">
            <span>Now</span><u>{project.now.what}</u>
        </a>
    {/if}
    {#each project.coming as change (change.id)}
        <a class="row1" href="#/changes/{on(change.id)}">
            <span>{change.asked ? 'Asked' : 'Soon'}</span>
            <span>
                <u>{change.what}</u>
                {#if change.failure}
                    <small>{stop(change.failure.sentence)}</small>
                {/if}
            </span>
        </a>
    {/each}
{/if}

{#if !away && project && project.ideas.length > 0}
    <h2 class="sub">Ideas, if you want them</h2>
    {#each project.ideas as idea (idea.changeId)}
        <a class="row1 one" href="#/changes/{on(idea.changeId)}">
            <u>{idea.what}</u>
        </a>
    {/each}
{/if}

<h2 class="sub">{away ? 'Done while you were away' : 'Done before'}</h2>
{#each all ? done : done.slice(0, FEW) as change (change.id)}
    <a class="row1" href="#/changes/{on(change.id)}">
        <span>{day(change.at, store.now)}</span>
        <span>
            <u>{change.what}</u>
            {#if away && many}
                <small>{store.card(change.projectId)?.name}</small>
            {/if}
            {#if ending(change)}<small>{stop(ending(change) ?? '')}</small>{/if}
        </span>
    </a>
{:else}
    <p>Nothing yet.</p>
{/each}
{#if !all && done.length > FEW}
    <button class="row1 one" onclick={() => (all = true)}>
        <u>Show all {done.length}</u>
    </button>
{/if}

<div class="btns">
    <button class="btn" onclick={() => openSheet('settings')}>
        {many ? `Settings of ${name}` : 'Settings'}
    </button>
    {#if many}
        <button class="btn" onclick={() => openSheet('apps')}>Apps</button>
    {/if}
</div>

<style>
    .row1 > span:first-child::first-letter {
        text-transform: uppercase;
    }
    .lines {
        margin-top: 14px;
        font-size: 1.25rem;
        line-height: 1.25;
    }
    li {
        position: relative;
        padding: 7px 0 7px 32px;
    }
    li::before {
        content: '';
        position: absolute;
        left: 3px;
        top: 11px;
        width: 17px;
        height: 9px;
        border: solid var(--ink);
        border-width: 0 0 2.5px 2.5px;
        transform: rotate(-45deg);
    }
    .no::before {
        top: 17px;
        height: 0;
        border-width: 0 0 2.5px;
        transform: none;
    }
    .btns {
        margin-top: 26px;
    }
</style>
