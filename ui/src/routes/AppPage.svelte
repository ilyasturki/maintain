<script lang="ts">
    import {
        loadApp,
        loadAppFindings,
        setAppMode,
        setAppPause,
        setAppTier,
    } from '../lib/api.ts'
    import Button from '../lib/components/Button.svelte'
    import Footer from '../lib/components/Footer.svelte'
    import Tag from '../lib/components/Tag.svelte'
    import { live } from '../lib/live.svelte.ts'
    import { refreshShared } from '../lib/store.svelte.ts'
    import { showToast } from '../lib/toast.svelte.ts'
    import {
        STATE_NAMES,
        WATCHER_NAMES,
        ago,
        inMinutes,
        plural,
        policyLines,
    } from '../lib/words.ts'

    let { id }: { id: string } = $props()

    const app = live(
        () => loadApp(id),
        () => id,
    )
    const findings = live(
        () => loadAppFindings(id),
        () => id,
    )

    const ORDER = [
        'proposed',
        'needs_you',
        'open',
        'queued',
        'fixing',
        'gave_up',
        'reverted',
        'merged',
        'dismissed',
        'resolved',
    ]
    const grouped = $derived(
        ORDER.map((state) => ({
            state,
            items: (findings.data?.findings ?? []).filter(
                (f) => f.state === state,
            ),
        })).filter((group) => group.items.length > 0),
    )
    const detail = $derived(app.data?.app ?? null)

    const MODES = [
        ['report', 'Report', 'Only reports. Never touches the repo.'],
        ['propose', 'Propose', 'Opens a branch and waits for your approval.'],
        ['auto', 'Auto', 'Merges alone what the list below allows.'],
    ] as const

    const TIERS = [
        ['prod', 'Production', 'Used by real people. Watched most closely.'],
        ['side', 'Side project', 'Not in production.'],
        ['archived', 'Archived', 'Left alone.'],
    ] as const

    const fixes = (n: number) => plural(n, 'fix', 'fixes')

    const forecast = $derived.by(() => {
        const f = detail?.forecast
        if (!f) return ''
        if (f.mode === 'auto')
            return `${fixes(f.mergeAlone)} would merge alone, ${f.waitForYou} would wait for you.`
        if (f.mode === 'propose')
            return `${fixes(f.waitForYou)} would wait for your approval, none would merge alone.`
        return f.onlyReported === 0 ?
                'The tool only reports here, and no fix is ready today.'
            :   `The tool only reports here. ${fixes(f.onlyReported)} could be made with another mode.`
    })

    async function chooseTier(tier: string) {
        try {
            await setAppTier(id, tier)
        } catch (error) {
            showToast(error instanceof Error ? error.message : String(error))
        }
        await Promise.all([app.reload(), refreshShared()])
    }

    async function chooseMode(mode: string) {
        try {
            await setAppMode(id, mode)
        } catch (error) {
            showToast(error instanceof Error ? error.message : String(error))
        }
        await Promise.all([app.reload(), refreshShared()])
    }

    async function pause(paused: boolean) {
        try {
            await setAppPause(id, paused)
        } catch (error) {
            showToast(error instanceof Error ? error.message : String(error))
        }
        await Promise.all([app.reload(), refreshShared()])
    }
</script>

<a class="back" href="#/apps">Apps</a>

{#if detail}
    <div class="head">
        <h1 class="mono">{detail.name}</h1>
        <p class="faint">
            {detail.stacks.join(' ')}
            {#if detail.paused}<Tag>Paused</Tag>{/if}
        </p>
        <p class="faint mono path">{detail.path}</p>
    </div>
    {#if detail.configError}
        <p class="err">Config error: {detail.configError}</p>
    {/if}

    <section>
        <h2>Findings</h2>
        {#each grouped as group (group.state)}
            <h3>
                {STATE_NAMES[group.state] ?? group.state}
                <span>{group.items.length}</span>
            </h3>
            <ul class="list">
                {#each group.items as finding (finding.id)}
                    <li>
                        <a href="#/f/{finding.id}">
                            <span class="sev faint">{finding.severity}</span>
                            <span class="t">{finding.title}</span>
                        </a>
                    </li>
                {/each}
            </ul>
        {:else}
            <p class="muted none">Nothing found here yet.</p>
        {/each}
    </section>

    <section>
        <h2>Watchers</h2>
        <ul class="list watchers">
            {#each detail.watchers as watcher (watcher.watcher)}
                <li>
                    <span class="w">
                        {WATCHER_NAMES[watcher.watcher] ?? watcher.watcher}
                    </span>
                    <span class="faint num">
                        last run {watcher.lastRun ?
                            ago(watcher.lastRun)
                        :   'never'}
                    </span>
                    <span class="faint num">
                        next run {inMinutes(watcher.nextRun)}
                    </span>
                    {#if watcher.lastError}<span class="err e mono">
                            {watcher.lastError}
                        </span>{/if}
                </li>
            {/each}
        </ul>
    </section>

    <section>
        <h2>What the tool may do</h2>
        <p class="faint">
            {detail.mode ?
                'The mode of this app.'
            :   'No mode chosen yet: the tool only scans and reports here.'}
        </p>
        <div class="modes" role="group" aria-label="Mode">
            {#each MODES as [value, label, hint] (value)}
                <Button
                    variant={detail.mode === value ? 'main' : 'sub'}
                    aria-pressed={detail.mode === value}
                    title={hint}
                    onclick={() => chooseMode(value)}
                >
                    {label}
                </Button>
            {/each}
        </div>
        <p class="forecast" data-forecast>{forecast}</p>
        <h3 class="sub">Tier</h3>
        <div class="modes" role="group" aria-label="Tier">
            {#each TIERS as [value, label, hint] (value)}
                <Button
                    variant={detail.tier === value ? 'main' : 'sub'}
                    aria-pressed={detail.tier === value}
                    title={hint}
                    onclick={() => chooseTier(value)}
                >
                    {label}
                </Button>
            {/each}
        </div>
    </section>

    <section>
        <h2>Policy</h2>
        <p class="faint">
            Read only, except the mode and tier above. To change a line, edit <span
                class="mono"
            >
                {detail.path}/.maintain.toml
            </span>
            under <span class="mono">[policy]</span>.
        </p>
        <ul class="list policy">
            {#each policyLines(detail.policy) as line (line.label)}
                <li>
                    <span class="muted">{line.label}</span>
                    <span>{line.value}</span>
                    <code class="mono faint">{line.toml}</code>
                </li>
            {/each}
        </ul>
    </section>

    <div class="pause">
        <Button onclick={() => pause(!detail.paused)}>
            {detail.paused ? 'Resume this app' : 'Pause this app'}
        </Button>
        <p class="faint">
            {detail.paused ?
                'Nothing scans, fixes or merges here until you resume.'
            :   'Stops scans, fixes and merges on this app only.'}
        </p>
    </div>
{:else if app.error}
    <p role="alert" class="err">{app.error}</p>
{/if}
<Footer />

<style>
    .modes {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
    }
    .back {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        color: var(--ink2);
    }
    .head {
        padding: 8px 0 0;
        display: grid;
        gap: 4px;
    }
    .head p {
        display: flex;
        gap: 8px;
        align-items: center;
    }
    .path {
        overflow-wrap: anywhere;
    }
    h2 {
        font-size: 0.9375rem;
        font-weight: 600;
        padding: var(--s5) 0 var(--s2);
    }
    h3 {
        font-size: 0.8125rem;
        font-weight: 600;
        color: var(--ink2);
        padding: 14px 0 4px;
    }
    h3 span {
        font-weight: 400;
        color: var(--ink3);
    }
    .list {
        list-style: none;
        padding: 0;
        border-top: 1px solid var(--rule);
    }
    .list li {
        border-bottom: 1px solid var(--rule);
    }
    .list a {
        display: flex;
        gap: 14px;
        padding: 10px 0;
        min-height: 44px;
        align-items: baseline;
    }
    .sev {
        flex: none;
        min-width: 4.5rem;
    }
    .t {
        overflow-wrap: anywhere;
    }
    .watchers li,
    .policy li {
        display: grid;
        gap: 2px 20px;
        padding: 10px 0;
    }
    .e {
        font-size: 0.8125rem;
        overflow-wrap: anywhere;
    }
    .err {
        color: var(--bad);
    }
    .modes {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
    }
    .pause {
        margin-top: var(--s5);
        display: flex;
        flex-wrap: wrap;
        gap: 8px 16px;
        align-items: center;
    }
    .none {
        padding: 8px 0;
    }
    .forecast {
        margin: 12px 0 4px;
    }
    .sub {
        padding-top: 20px;
    }
    code {
        overflow-wrap: anywhere;
    }
    @media (hover: hover) {
        .list a:hover {
            background: var(--raise);
        }
    }
    @media (min-width: 900px) {
        .watchers li {
            grid-template-columns: 200px 200px 1fr;
            align-items: baseline;
        }
        .watchers .e {
            grid-column: 1 / -1;
        }
        .policy li {
            grid-template-columns: 200px minmax(0, 1fr) 280px;
            align-items: baseline;
        }
    }
</style>
