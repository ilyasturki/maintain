<script lang="ts">
    import { tick } from 'svelte'
    import type {
        ChangeSummary,
        Focus,
        NeedsYou,
        Project,
    } from '../../../src/api/product.ts'
    import { Refused, on, post } from '../lib/api.ts'
    import {
        closeSheet,
        openSheet,
        replace,
        router,
    } from '../lib/router.svelte.ts'
    import {
        Action,
        loadHome,
        loadProject,
        saidOf,
        store,
    } from '../lib/store.svelte.ts'
    import {
        FREEDOMS,
        JOBS,
        capital,
        count,
        day,
        lasting,
        stop,
        waitsAs,
    } from '../lib/words.ts'
    import Back from '../parts/Back.svelte'
    import Command from '../parts/Command.svelte'
    import Done from '../parts/Done.svelte'
    import Glass from '../parts/Glass.svelte'
    import Need from '../parts/Need.svelte'
    import Sheet from '../parts/Sheet.svelte'
    import Together from '../parts/Together.svelte'

    const REMOVE_SECONDS = 40
    const BRING_SECONDS = 180
    const NEAR = 3

    let { id }: { id: string } = $props()

    let card = $derived(store.card(id))
    let project = $derived(store.project?.id === id ? store.project : null)
    let needs = $derived(project?.needsYou ?? store.needs(id))
    let first = $derived(needs[0] ?? null)
    let behind = $derived(needs.slice(1))
    let ideas = $derived(project?.ideas ?? [])
    let coming = $derived(project?.coming ?? [])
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
    const removeAct = new Action()
    const folderAct = new Action()
    let brought = $state(false)
    let given = $state('')
    let changing = $state<string | null>(null)
    let wish = $state('')
    let address = $derived(card?.url ?? '')
    let unopened = $state<string | null>(null)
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
            const change = await post<'/api/projects/:id/ask'>(
                `/api/projects/${on(id)}/ask`,
                { text },
            )
            wish = ''
            await Promise.all([loadHome(), loadProject(id)])
            asked = change
        })
    }
    function saveAddress(event: SubmitEvent): void {
        event.preventDefault()
        void addressAct.run(async () => {
            const url = address.trim() || null
            try {
                await put(
                    post<'/api/projects/:id/url'>(
                        `/api/projects/${on(id)}/url`,
                        { url, sure: url === unopened },
                    ),
                )
            } catch (error) {
                if (error instanceof Refused && error.status === 409)
                    unopened = url
                throw error
            }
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
    const settingTool = (at: number): void =>
        void focusOn(
            () =>
                toolOf(document.body, at, 'change')
                ?? document.querySelector('dialog button'),
        )
    const removeSetting = async (name: string) => {
        const at = project?.settings.indexOf(name) ?? 0
        if (await setSetting(name, '')) settingTool(at)
    }
    const saveSetting = async (event: SubmitEvent, name: string) => {
        event.preventDefault()
        if (!given.trim()) return
        const at = project?.settings.indexOf(name) ?? -1
        if ((await setSetting(name, given)) && at >= 0) settingTool(at)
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
    const bring = () =>
        folderAct.run(async () => {
            await put(
                post<'/api/projects/:id/folder'>(
                    `/api/projects/${on(id)}/folder`,
                    null,
                    BRING_SECONDS,
                ),
            )
            brought = true
        })
    const remove = () =>
        removeAct.run(async () => {
            await post<'/api/projects/:id/remove'>(
                `/api/projects/${on(id)}/remove`,
                null,
                REMOVE_SECONDS,
            )
            store.project = null
            replace('#/')
            await loadHome()
        })
    async function focusOn(find: () => HTMLElement | null): Promise<void> {
        await tick()
        find()?.focus()
    }
    const toolOf = (list: HTMLElement | undefined, at: number, tool: string) =>
        list?.querySelectorAll<HTMLElement>(`[data-tool="${tool}"]`)[at] ?? null
    let list = $state<HTMLElement>()
    const removeRule = async (index: number) => {
        if (!project) return
        const rest = project.rules.filter((_, i) => i !== index)
        if (!(await setRules(rest))) return
        const at = Math.min(index, rest.length - 1)
        void focusOn(
            () =>
                toolOf(list, at, 'remove')
                ?? list?.querySelector('.new input')
                ?? null,
        )
    }
    const stopEditing = (index: number): void => {
        editing = null
        void focusOn(() => toolOf(list, index, 'edit'))
    }
    const addRule = async (event: SubmitEvent) => {
        event.preventDefault()
        if (!rule.trim() || !project) return
        if (await setRules([...project.rules, rule.trim()])) rule = ''
    }
    const saveRule = async (event: SubmitEvent, index: number) => {
        event.preventDefault()
        if (!project) return
        if (!edited.trim()) {
            ruleAct.error =
                'A rule cannot be empty, so it stays as it was. Remove takes it away'
            stopEditing(index)
            return
        }
        const rules = project.rules.map((r, i) => (i === index ? edited : r))
        if (await setRules(rules)) stopEditing(index)
    }
    const sending = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
        event.preventDefault()
        ;(event.currentTarget as HTMLTextAreaElement).form?.requestSubmit()
    }
    const focused = (node: HTMLElement) => node.focus()

    let inLine = $derived(coming.find((change) => change.id === asked?.id))
    let follows = $derived(
        inLine?.next
            ?? (project?.now?.changeId === asked?.id ?
                'It has started.'
            :   null),
    )
    let line = $derived(store.lost ? '' : (project?.says ?? ''))
    let open = $derived(router.route.open)
</script>

{#snippet waiting(need: NeedsYou)}
    <li>
        <a href="#/changes/{on(need.changeId)}">
            <span>{need.what}</span>
            <span class="small q">{waitsAs(need)}</span>
        </a>
    </li>
{/snippet}

{#if store.missing}
    <main class="page">
        <Back href="#/" label="All apps" />
        <h1 tabindex="-1">{stop(store.missing)}</h1>
    </main>
{:else if card}
    <main class="page">
        <Back href="#/" label="All apps" />
        <div class="head">
            <h1 tabindex="-1">{card.name}</h1>
            {#if card.url}
                <p class="small q where">
                    <a href={card.url} target="_blank" rel="noreferrer">
                        {card.url.replace(/^https?:\/\/|\/$/g, '')}
                    </a>
                </p>
            {/if}
        </div>
        <div class="app">
            <div
                class="window"
                data-look={paused || everything ? 'closed'
                : works ? 'bright'
                : 'clear'}
            >
                <Glass
                    name={card.name}
                    picture={card.picture}
                    look={card.state === 'paused' ? 'closed'
                    : works ? 'bright'
                    : 'clear'}
                    calls={first !== null && !store.lost}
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
                {#if project?.drawn && !store.lost}
                    <p class="small q">{project.drawn}</p>
                {/if}
                {#each project?.notes ?? [] as note (note)}
                    <p class="small q">{note}</p>
                {/each}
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
                {#if first && !store.lost}
                    <section class="note" aria-label="Needs you">
                        {#if behind.length > 0}
                            <h2 class="small q">
                                {needs.length} things need you
                            </h2>
                        {/if}
                        {#key first.changeId}
                            <Need
                                need={first}
                                name={card.name}
                                named={false}
                                wide
                            />
                        {/key}
                        {#if behind.length > 0}
                            <ul class="behind">
                                {#each behind.slice(0, behind.length > NEAR + 1 ? NEAR : undefined) as need (need.changeId)}
                                    {@render waiting(need)}
                                {/each}
                            </ul>
                            {#if behind.length > NEAR + 1}
                                <button
                                    class="lnk"
                                    onclick={() => openSheet('waiting')}
                                >
                                    See all {needs.length}
                                </button>
                            {/if}
                        {/if}
                    </section>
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
                            ?? (card.focus ?
                                'Choose a job to go on.'
                            :   'Nothing happens until you choose a job.')}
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
                            {:else if asked && follows}
                                {store.lost ? '' : follows}
                                <a class="lnk" href="#/changes/{on(asked.id)}">
                                    Follow it
                                </a>
                            {/if}
                        </p>
                    </form>
                {/if}
                <div class="rows">
                    {#if card.focus}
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
                                    [
                                        coming.length > 0
                                            && `${coming.length} in line`,
                                        ideas.length > 0
                                            && count(
                                                ideas.length,
                                                'suggestion',
                                            ),
                                    ]
                                        .filter(Boolean)
                                        .join(', ') || 'Nothing planned'
                                :   ''}
                            </span>
                        </button>
                        <button onclick={() => openSheet('rules')}>
                            <span>Your rules</span><span>
                                {project ? project.rules.length || 'None' : ''}
                            </span>
                        </button>
                        <button onclick={() => openSheet('free')}>
                            <span>Before going online</span><span>
                                {FREEDOMS.find((f) => f.id === card.freedom)
                                    ?.name}
                            </span>
                        </button>
                    {/if}
                    <button onclick={() => openSheet('settings')}>
                        <span>Its settings</span><span>
                            {card.url ? '' : 'Web address not given'}
                        </span>
                    </button>
                </div>
                {#if !store.lost && (project?.folder || brought)}
                    <section class="folder" aria-label="Your folder">
                        {#if project?.folder}
                            <p>{project.folder.sentence}</p>
                            {#if project.folder.words}
                                <p class="small q">
                                    Give this to the AI you build with:
                                </p>
                                <Command command={project.folder.words} />
                            {:else}
                                <button
                                    class="btn"
                                    disabled={folderAct.busy}
                                    onclick={bring}
                                >
                                    Bring them there
                                </button>
                            {/if}
                        {/if}
                        <p role="status" class="small">
                            {#if folderAct.error}
                                <span class="wrong">
                                    {stop(folderAct.error)}
                                </span>
                            {:else if brought && !project?.folder}
                                Your folder has the latest changes.
                            {/if}
                        </p>
                    </section>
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
    {:else if open === 'waiting'}
        <Sheet title="{needs.length} things need you">
            <ul class="behind">
                {#each needs as need (need.changeId)}
                    {@render waiting(need)}
                {/each}
            </ul>
        </Sheet>
    {:else if project && open === 'next'}
        <Sheet title="Coming up">
            {#each ideas as idea (idea.changeId)}
                <div class="item">
                    <p class="small q">
                        {idea.type === 'idea' ?
                            'An idea, waiting for your yes'
                        :   'Made, if you want it'}
                    </p>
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
            {#if project.says && coming.length + ideas.length > 0 && !works && !store.lost}
                <p class="item q">{project.says}</p>
            {:else if coming.length + ideas.length === 0}
                <p class="q">Nothing planned.</p>
            {/if}
        </Sheet>
    {:else if project && open?.startsWith('same-')}
        <Together
            id={open.slice('same-'.length)}
            needs={[...project.needsYou, ...project.ideas]}
        />
    {:else if project && open === 'rules'}
        <Sheet title="Your rules">
            <div bind:this={list}>
                <p class="q intro">
                    Every finished change to {card.name} is read against them before
                    it goes online. When that cannot be done, it waits.
                </p>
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
                                        ruleAct.error = null
                                        stopEditing(index)
                                    }}
                                />
                                <button
                                    class="btn solid"
                                    disabled={ruleAct.busy}
                                >
                                    Save
                                </button>
                            </form>
                        {:else}
                            <p>{text}</p>
                            {#if project.ruleKeeps[index]}
                                <p class="small q">
                                    {project.ruleKeeps[index]}
                                </p>
                            {/if}
                            <div class="tools">
                                <button
                                    class="lnk"
                                    data-tool="edit"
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
                                    data-tool="remove"
                                    aria-label="Remove: {text}"
                                    disabled={ruleAct.busy}
                                    onclick={() => removeRule(index)}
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
                    <button class="btn solid" disabled={ruleAct.busy}>
                        Add
                    </button>
                </form>
                {#if ruleAct.error}
                    <p class="wrong" role="alert">{stop(ruleAct.error)}</p>
                {/if}
            </div>
        </Sheet>
    {:else if project && open === 'settings'}
        <Sheet title="Its settings">
            <p>Its web address</p>
            <p class="q small">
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
                    bind:value={address}
                />
                <button class="btn solid" disabled={addressAct.busy}>
                    {unopened && address.trim() === unopened ?
                        'Keep it'
                    :   'Save'}
                </button>
            </form>
            {#if addressAct.error}
                <p class="wrong" role="alert">{stop(addressAct.error)}</p>
            {/if}
            {#if project.settings.length > 0}
                <p class="keys">What it needs to start</p>
                <p class="q small">
                    Kept on this computer: the AI never sees them.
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
                                    data-tool="change"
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
                                    onclick={() => removeSetting(name)}
                                >
                                    Remove
                                </button>
                            </div>
                        {/if}
                    </div>
                {/each}
            {/if}
            {#if settingAct.error}
                <p class="wrong" role="alert">{stop(settingAct.error)}</p>
            {/if}
            <button class="lnk gone" onclick={() => openSheet('remove')}>
                Remove this app
            </button>
        </Sheet>
    {:else if open === 'remove'}
        <Sheet title="Remove {card.name}?">
            <p class="q intro">
                Nobody looks after it any more, and what was done here is
                forgotten. The app itself, its files and what is online stay as
                they are.
            </p>
            <div class="acts">
                <button
                    class="btn solid"
                    disabled={removeAct.busy}
                    onclick={remove}
                >
                    Remove it
                </button>
                <button class="btn" data-first onclick={closeSheet}>
                    Keep it
                </button>
            </div>
            {#if removeAct.error}
                <p class="wrong" role="alert">{stop(removeAct.error)}</p>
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
            {#if project?.unproven && card.freedom !== 'ask'}
                {@const { opens, ask, asked } = project.unproven}
                <div class="unproven">
                    <p>
                        {card.name} has no checks of its own{(
                            card.freedom === 'everything' && opens
                        ) ?
                            ': a change goes online once its page opens, neither empty nor in error, and no text is seen to become unreadable on a computer’s screen. Its looks are not judged beyond that.'
                        : opens ? ', so its changes still wait for your yes.'
                        : ' and is not seen to open, so its changes still wait for your yes.'}
                    </p>
                    {#if asked}
                        <a class="lnk" href="#/changes/{on(asked)}">
                            Follow the checks being added
                        </a>
                    {:else}
                        <button
                            class="btn"
                            disabled={freeAct.busy}
                            onclick={() =>
                                freeAct.run(async () => {
                                    await post<'/api/projects/:id/ask'>(
                                        `/api/projects/${on(id)}/ask`,
                                        { text: ask },
                                    )
                                    await Promise.all([
                                        loadHome(),
                                        loadProject(id),
                                    ])
                                })}
                        >
                            Add checks first
                        </button>
                    {/if}
                </div>
            {/if}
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
    .where a {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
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
    .unproven,
    .folder {
        display: grid;
        justify-items: start;
        gap: 10px;
    }
    .unproven {
        margin-top: 16px;
    }
    .folder {
        grid-template-columns: minmax(0, 1fr);
    }
    .folder :global(code) {
        font: inherit;
        font-size: 0.8125rem;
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
    h2 {
        margin-bottom: 8px;
        font-weight: 400;
    }
    .behind {
        margin-top: 16px;
    }
    .behind li {
        border-top: 1px solid var(--line);
    }
    .behind a {
        display: grid;
        align-content: center;
        min-height: 52px;
        padding: 8px 0;
        overflow-wrap: anywhere;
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
    .keys {
        margin-top: 28px;
    }
    .gone {
        margin-top: 28px;
        min-height: 44px;
        color: var(--ink-2);
        font-size: 0.8125rem;
    }
    .acts {
        display: flex;
        gap: 10px;
    }
    .acts .btn {
        flex: 1;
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
        .where a:hover {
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
