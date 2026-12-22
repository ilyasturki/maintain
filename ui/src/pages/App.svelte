<script lang="ts">
    import type {
        ChangeSummary,
        Focus,
        Project,
    } from '../../../src/api/product.ts'
    import { on, post } from '../lib/api.ts'
    import { closeSheet, openSheet, router } from '../lib/router.svelte.ts'
    import {
        Action,
        isIdea,
        loadHome,
        loadProject,
        saidOf,
        store,
    } from '../lib/store.svelte.ts'
    import {
        FREEDOMS,
        JOBS,
        at,
        capital,
        day,
        lasting,
        moment,
        stop,
    } from '../lib/words.ts'
    import Back from '../parts/Back.svelte'
    import Done from '../parts/Done.svelte'
    import Glass from '../parts/Glass.svelte'
    import Need from '../parts/Need.svelte'
    import Sheet from '../parts/Sheet.svelte'

    let { id }: { id: string } = $props()

    let card = $derived(store.card(id))
    let project = $derived(store.project?.id === id ? store.project : null)
    let needs = $derived(project?.needsYou ?? store.needs(id))
    let urgent = $derived(needs.find((need) => need.type !== 'idea') ?? null)
    let ideas = $derived(needs.filter((need) => need.type === 'idea'))
    let coming = $derived(
        (project?.coming ?? []).filter((change) => !isIdea(change)),
    )
    let works = $derived(card?.state === 'working' && store.alive)
    let everything = $derived(store.home?.status.paused === true)
    let paused = $derived(
        project ?
            project.pausedAt !== null
        :   card?.state === 'paused' && !everything,
    )
    let job = $derived(paused ? 'paused' : (card?.focus ?? null))
    let live = $derived(
        works ? saidOf(id, project?.now?.changeId ?? null) : null,
    )

    const jobAct = new Action()
    const askAct = new Action()
    const ruleAct = new Action()
    const freeAct = new Action()
    const addressAct = new Action()
    const settingAct = new Action()
    let given = $state('')
    let changing = $state<string | null>(null)
    let wish = $state('')
    let address = $derived(card?.url ?? '')
    let rule = $state('')
    let editing = $state<number | null>(null)
    let edited = $state('')
    let asked = $state.raw<ChangeSummary | null>(null)

    async function put(answer: Promise<Project>): Promise<void> {
        store.project = await answer
        await loadHome()
    }
    const choose = (next: Focus | 'paused') => {
        if (next === job) return
        void jobAct.run(() =>
            put(
                next === 'paused' ?
                    post<'/api/projects/:id/pause'>(
                        `/api/projects/${on(id)}/pause`,
                        null,
                    )
                :   post<'/api/projects/:id/start'>(
                        `/api/projects/${on(id)}/start`,
                        { focus: next },
                    ),
            ),
        )
    }
    const ask = (event: SubmitEvent) => {
        event.preventDefault()
        const text = wish.trim()
        if (!text) return
        void askAct.run(async () => {
            asked = await post<'/api/projects/:id/ask'>(
                `/api/projects/${on(id)}/ask`,
                { text },
            )
            wish = ''
            await Promise.all([loadHome(), loadProject(id)])
        })
    }
    function saveAddress(event: SubmitEvent): void {
        event.preventDefault()
        void addressAct.run(async () => {
            await put(
                post<'/api/projects/:id/url'>(`/api/projects/${on(id)}/url`, {
                    url: address.trim() || null,
                }),
            )
            closeSheet()
        })
    }
    const setSetting = (name: string, value: string) =>
        settingAct.run(async () => {
            await put(
                post<'/api/projects/:id/setting'>(
                    `/api/projects/${on(id)}/setting`,
                    { name, value },
                ),
            )
            given = ''
            changing = null
        })
    const saveSetting = (event: SubmitEvent, name: string) => {
        event.preventDefault()
        if (given.trim()) void setSetting(name, given)
    }
    const setRules = (rules: string[]) =>
        ruleAct.run(() =>
            put(
                post<'/api/projects/:id/rules'>(
                    `/api/projects/${on(id)}/rules`,
                    { rules },
                ),
            ),
        )
    const addRule = async (event: SubmitEvent) => {
        event.preventDefault()
        if (!rule.trim() || !project) return
        if (await setRules([...project.rules, rule.trim()])) rule = ''
    }
    const saveRule = async (event: SubmitEvent, index: number) => {
        event.preventDefault()
        if (!project) return
        const rules = project.rules.map((r, i) => (i === index ? edited : r))
        if (await setRules(rules)) editing = null
    }
    const sending = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
        event.preventDefault()
        ;(event.currentTarget as HTMLTextAreaElement).form?.requestSubmit()
    }
    const focused = (node: HTMLElement) => node.focus()

    let lookAt = $derived(
        project?.next?.sentence.startsWith('Look over ') ?
            project.next.at
        :   null,
    )
    let line = $derived(
        !card ? ''
        : everything && card.state === 'paused' ? 'Everything is paused.'
        : paused && project?.pausedAt ?
            `Paused by you since ${moment(project.pausedAt, store.now)}.`
        : card.state === 'new' ? 'Nobody looks after it yet.'
        : works ? stop(project?.now?.what ?? card.line)
        : project?.trouble ? stop(project.trouble)
        : !store.alive ? ''
        : lookAt ? `Resting. It looks again ${at(lookAt, store.now)}.`
        : project?.next && !project.next.at ?
            stop(project.next.sentence.replace(/^Next for .*?: /, 'Next: '))
        : card.state === 'calling' ? 'Resting.'
        : stop(card.line),
    )
    let open = $derived(router.route.open)
</script>

{#if store.missing && !card}
    <main class="page">
        <Back href="#/" label="All apps" />
        <h1 tabindex="-1">{stop(store.missing)}</h1>
    </main>
{:else if card}
    <main class="page">
        <Back href="#/" label="All apps" />
        <div class="head">
            <h1 tabindex="-1">{card.name}</h1>
            <p class="small q where">
                {#if card.url}
                    <a href={card.url} target="_blank" rel="noreferrer">
                        {card.url.replace(/^https?:\/\/|\/$/g, '')}
                    </a>
                {/if}
                <button
                    class="lnk"
                    aria-label={card.url ? 'Edit its web address' : undefined}
                    onclick={() => openSheet('address')}
                >
                    {card.url ? 'Edit' : 'Add its web address'}
                </button>
            </p>
        </div>
        <div class="app">
            <div
                class="window"
                data-look={paused || everything ? 'closed'
                : works ? 'bright'
                : 'dimmed'}
            >
                <Glass
                    name={card.name}
                    picture={card.picture}
                    look={card.state === 'paused' ? 'closed'
                    : works ? 'bright'
                    : 'dimmed'}
                    calls={needs.length > 0}
                    pane={router.pane === id ? 'pane' : undefined}
                />
                <p class="now">
                    <span>{line}</span>
                    {#if works && project?.now}
                        <span class="q">
                            {live ? stop(live) : 'Working on it,'}
                            {project.now.stepStartedAt ?
                                capital(
                                    lasting(
                                        project.now.stepStartedAt,
                                        store.now,
                                    ),
                                )
                            :   ''}
                        </span>
                        {#if project.now.changeId}
                            <a
                                class="lnk"
                                href="#/changes/{on(project.now.changeId)}"
                            >
                                Follow it
                            </a>
                        {/if}
                    {/if}
                </p>
            </div>
            <div class="side">
                {#if project?.needsSetting && !store.lost}
                    {@const name = project.needsSetting}
                    <form
                        class="note"
                        onsubmit={(event) => saveSetting(event, name)}
                    >
                        <p class="lacks">
                            It cannot start until {name} is set.
                        </p>
                        <div class="field">
                            <input
                                type="password"
                                aria-label="Value of {name}"
                                placeholder="Its value"
                                autocomplete="off"
                                enterkeyhint="done"
                                bind:value={given}
                            />
                            <button
                                class="btn solid"
                                disabled={settingAct.busy}
                            >
                                Save
                            </button>
                        </div>
                        <p class="small q">
                            Kept on this computer. The AI never sees it.
                        </p>
                        {#if settingAct.error}
                            <p class="wrong" role="alert">
                                {stop(settingAct.error)}
                            </p>
                        {/if}
                    </form>
                {/if}
                {#if urgent && !store.lost}
                    <div class="note">
                        {#key urgent.changeId}
                            <Need
                                need={urgent}
                                name={card.name}
                                named={false}
                                wide
                            />
                        {/key}
                    </div>
                {/if}
                <div class="job">
                    <div class="seg" role="group" aria-label="Its job">
                        {#each [...JOBS, { id: 'paused' as const, name: 'Paused' }] as choice (choice.id)}
                            <button
                                aria-pressed={job === choice.id}
                                disabled={jobAct.busy}
                                onclick={() => choose(choice.id)}
                            >
                                {choice.name}
                            </button>
                        {/each}
                    </div>
                    <p class="small q">
                        {JOBS.find((choice) => choice.id === job)?.line
                            ?? 'Nothing happens until you choose a job.'}
                    </p>
                    {#if jobAct.error}
                        <p class="wrong" role="alert">{stop(jobAct.error)}</p>
                    {/if}
                </div>
                {#if card.focus}
                    <form onsubmit={ask}>
                        <div class="field">
                            <textarea
                                rows="1"
                                aria-label="Ask for something"
                                placeholder="Ask for something"
                                autocomplete="off"
                                enterkeyhint="send"
                                maxlength="4000"
                                bind:value={wish}
                                onkeydown={sending}
                                onfocus={() => (asked = null)}></textarea>
                            <button class="btn solid" disabled={askAct.busy}>
                                Ask
                            </button>
                        </div>
                        <p class="small after" role="status">
                            {#if askAct.error}
                                <span class="wrong">{stop(askAct.error)}</span>
                            {:else if asked}
                                Added to Coming up.
                                <a class="lnk" href="#/changes/{on(asked.id)}">
                                    Follow it
                                </a>
                            {/if}
                        </p>
                    </form>
                    <div class="rows">
                        <button onclick={() => openSheet('done')}>
                            <span>What was done</span><span>
                                {project?.done[0] ?
                                    capital(day(project.done[0].at, store.now))
                                : project ? 'Nothing yet'
                                : ''}
                            </span>
                        </button>
                        <button onclick={() => openSheet('next')}>
                            <span>Coming up</span><span>
                                {project ?
                                    coming.length + ideas.length || 'Nothing'
                                :   ''}
                            </span>
                        </button>
                        <button onclick={() => openSheet('rules')}>
                            <span>Your rules</span><span>
                                {project ? project.rules.length || 'None' : ''}
                            </span>
                        </button>
                        {#if project?.settings.length}
                            <button onclick={() => openSheet('settings')}>
                                <span>Its settings</span><span>
                                    {project.settings.length}
                                </span>
                            </button>
                        {/if}
                        <button onclick={() => openSheet('free')}>
                            <span>Before going online</span><span>
                                {FREEDOMS.find((f) => f.id === card.freedom)
                                    ?.name}
                            </span>
                        </button>
                    </div>
                {/if}
            </div>
        </div>
    </main>

    {#if project && open === 'done'}
        <Sheet title="What was done">
            <ul>
                {#each project.done as change (change.id)}<Done
                        {change}
                    />{/each}
            </ul>
            {#if project.done.length === 0}
                <p class="q">Nothing yet.</p>
            {/if}
        </Sheet>
    {:else if project && open === 'next'}
        <Sheet title="Coming up">
            {#each ideas as idea (idea.changeId)}
                <div class="item">
                    <p class="small q">An idea, waiting for your yes</p>
                    <Need need={idea} name={card.name} named={false} bare />
                </div>
            {/each}
            <ul>
                {#each coming as change (change.id)}
                    <li class="item">
                        {#if change.asked}<p class="small q">
                                You asked for it
                            </p>{/if}
                        <a href="#/changes/{on(change.id)}">{change.what}</a>
                        {#if change.failure}
                            <p class="small q">
                                {stop(change.failure.sentence)}
                            </p>
                        {/if}
                    </li>
                {/each}
            </ul>
            {#if lookAt}
                <p class="item q">
                    {capital(at(lookAt, store.now))}, it looks over {card.name}
                    again.
                </p>
            {:else if project.next?.at}
                <p class="item q">{stop(card.line)}</p>
            {:else if coming.length + ideas.length === 0}
                <p class="q">Nothing planned.</p>
            {/if}
        </Sheet>
    {:else if project && open === 'rules'}
        <Sheet title="Your rules">
            <p class="q intro">Every change to {card.name} keeps to them.</p>
            {#each project.rules as text, index (`${index}${text}`)}
                <div class="item">
                    {#if editing === index}
                        <form
                            class="field"
                            onsubmit={(event) => saveRule(event, index)}
                        >
                            <input
                                aria-label="Rule"
                                maxlength="300"
                                autocomplete="off"
                                bind:value={edited}
                                {@attach focused}
                                onkeydown={(event) => {
                                    if (event.key !== 'Escape') return
                                    event.preventDefault()
                                    editing = null
                                }}
                            />
                            <button class="btn solid" disabled={ruleAct.busy}>
                                Save
                            </button>
                        </form>
                    {:else}
                        <p>{text}</p>
                        <div class="tools">
                            <button
                                class="lnk"
                                aria-label="Edit: {text}"
                                onclick={() => {
                                    edited = text
                                    editing = index
                                }}
                            >
                                Edit
                            </button>
                            <button
                                class="lnk"
                                aria-label="Remove: {text}"
                                disabled={ruleAct.busy}
                                onclick={() =>
                                    setRules(
                                        project.rules.filter(
                                            (_, i) => i !== index,
                                        ),
                                    )}
                            >
                                Remove
                            </button>
                        </div>
                    {/if}
                </div>
            {/each}
            <form class="field new" onsubmit={addRule}>
                <input
                    aria-label="New rule"
                    placeholder="Never change the logo"
                    maxlength="300"
                    autocomplete="off"
                    enterkeyhint="done"
                    bind:value={rule}
                />
                <button class="btn solid" disabled={ruleAct.busy}>Add</button>
            </form>
            {#if ruleAct.error}
                <p class="wrong" role="alert">{stop(ruleAct.error)}</p>
            {/if}
        </Sheet>
    {:else if project && open === 'settings'}
        <Sheet title="Its settings">
            <p class="q intro">
                What {card.name} needs to start. Kept on this computer: the AI never
                sees them.
            </p>
            {#each project.settings as name (name)}
                <div class="item">
                    <p>{name}</p>
                    {#if changing === name}
                        <form
                            class="field"
                            onsubmit={(event) => saveSetting(event, name)}
                        >
                            <input
                                type="password"
                                aria-label="New value of {name}"
                                placeholder="Its new value"
                                autocomplete="off"
                                enterkeyhint="done"
                                bind:value={given}
                                {@attach focused}
                            />
                            <button
                                class="btn solid"
                                disabled={settingAct.busy}
                            >
                                Save
                            </button>
                        </form>
                    {:else}
                        <div class="tools">
                            <button
                                class="lnk"
                                aria-label="Change {name}"
                                onclick={() => {
                                    given = ''
                                    changing = name
                                }}
                            >
                                Change
                            </button>
                            <button
                                class="lnk"
                                aria-label="Remove {name}"
                                disabled={settingAct.busy}
                                onclick={() => setSetting(name, '')}
                            >
                                Remove
                            </button>
                        </div>
                    {/if}
                </div>
            {/each}
            {#if project.settings.length === 0}
                <p class="q">None.</p>
            {/if}
            {#if settingAct.error}
                <p class="wrong" role="alert">{stop(settingAct.error)}</p>
            {/if}
        </Sheet>
    {:else if open === 'address'}
        <Sheet title="Its web address">
            <p class="q intro">
                Where people open {card.name}. Its picture is taken there.
            </p>
            <form class="field new" onsubmit={saveAddress}>
                <input
                    aria-label="Web address"
                    inputmode="url"
                    placeholder="example.com"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    enterkeyhint="done"
                    data-first
                    bind:value={address}
                />
                <button class="btn solid" disabled={addressAct.busy}>
                    Save
                </button>
            </form>
            {#if addressAct.error}
                <p class="wrong" role="alert">{stop(addressAct.error)}</p>
            {/if}
        </Sheet>
    {:else if open === 'free'}
        <Sheet title="Before going online">
            <div role="radiogroup" aria-labelledby="sheet-title">
                {#each FREEDOMS as choice (choice.id)}
                    <label class="radio">
                        <input
                            type="radio"
                            name="freedom"
                            value={choice.id}
                            checked={card.freedom === choice.id}
                            onchange={() =>
                                freeAct.run(() =>
                                    put(
                                        post<'/api/projects/:id/freedom'>(
                                            `/api/projects/${on(id)}/freedom`,
                                            { freedom: choice.id },
                                        ),
                                    ),
                                )}
                        />
                        <span>
                            {choice.name}<br /><span class="small q">
                                {choice.line}
                            </span>
                        </span>
                    </label>
                {/each}
            </div>
            {#if freeAct.error}
                <p class="wrong" role="alert">{stop(freeAct.error)}</p>
            {/if}
        </Sheet>
    {/if}
{/if}

<style>
    .head {
        margin: 8px 0 22px;
    }
    .where {
        display: flex;
        flex-wrap: wrap;
        gap: 0 14px;
        align-items: center;
        margin-top: 4px;
    }
    .where > * {
        font-size: inherit;
        color: inherit;
        min-height: 32px;
        display: flex;
        align-items: center;
        overflow-wrap: anywhere;
    }
    h1 {
        overflow-wrap: anywhere;
    }
    .app {
        display: grid;
        gap: 28px;
        grid-template-columns: minmax(0, 1fr);
    }
    .side {
        display: contents;
    }
    .lacks,
    .item > p {
        overflow-wrap: anywhere;
    }
    form.note {
        display: grid;
        gap: 10px;
    }
    .window {
        width: 100%;
        max-width: 300px;
        justify-self: center;
    }
    .note {
        order: -1;
        border-radius: 8px;
        background: var(--raised);
        padding: 18px;
        box-shadow: 0 0 0 1px var(--line);
    }
    .now {
        padding-top: 14px;
        display: grid;
        gap: 2px;
        justify-items: start;
        text-wrap: pretty;
        min-height: 40px;
    }
    .job {
        display: grid;
        gap: 10px;
    }
    .after:not(:empty) {
        padding-top: 6px;
    }
    .rows {
        display: grid;
    }
    .rows button {
        display: flex;
        justify-content: space-between;
        gap: 16px;
        align-items: center;
        min-height: 52px;
        border-top: 1px solid var(--line);
    }
    .rows button span:last-child {
        color: var(--ink-2);
        font-size: 0.8125rem;
        text-align: right;
    }
    .radio {
        display: flex;
        gap: 12px;
        align-items: flex-start;
        padding: 14px 0;
        border-top: 1px solid var(--line);
        cursor: pointer;
    }
    .radio input {
        width: 18px;
        height: 18px;
        margin-top: 3px;
        accent-color: var(--ink);
        flex: none;
    }
    .intro {
        margin-bottom: 14px;
    }
    .tools {
        display: flex;
        gap: 18px;
    }
    .new {
        margin: 12px 0;
    }
    li {
        list-style: none;
    }
    @media (hover: hover) {
        .rows button:hover span:first-child,
        li a:hover {
            text-decoration: underline;
            text-underline-offset: 4px;
        }
        .where > :hover {
            color: var(--ink);
        }
    }
    @media (min-width: 1000px) {
        .head {
            max-width: calc(100% - 460px);
        }
        .app {
            grid-template-columns: minmax(0, 1fr) 380px;
            column-gap: 80px;
            align-items: start;
        }
        .window {
            max-width: 610px;
            justify-self: start;
        }
        .side {
            display: grid;
            grid-template-columns: minmax(0, 1fr);
            gap: 28px;
            align-content: start;
            margin-top: -76px;
        }
    }
</style>
