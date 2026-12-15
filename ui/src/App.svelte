<script lang="ts">
    import type { AppSummary, FindingSummary } from '../../src/api/types.ts'
    import { loadApps, loadFindings } from './api.ts'
    import './app.css'

    let apps = $state<AppSummary[]>([])
    let findings = $state<FindingSummary[]>([])
    let error = $state<string | null>(null)
    let loaded = $state(false)

    async function refresh() {
        try {
            const [a, f] = await Promise.all([loadApps(), loadFindings()])
            apps = a.apps
            findings = f.findings
            error = null
        } catch (e) {
            error = e instanceof Error ? e.message : String(e)
        }
        loaded = true
    }

    refresh()
</script>

<h1>maintain</h1>
{#if error}
    <p role="alert">{error}</p>
{:else if !loaded}
    <p>Loading…</p>
{:else if apps.length === 0}
    <p>No apps yet: run <code>maintain add &lt;path&gt;</code>.</p>
{:else}
    {#each apps as app (app.id)}
        <section data-app={app.id}>
            <h2>{app.name}</h2>
            <ul>
                {#each findings.filter((f) => f.appId === app.id) as finding (finding.id)}
                    <li data-finding={finding.id}>
                        <strong>{finding.severity}</strong>
                        {finding.title}
                        <small>({finding.state})</small>
                    </li>
                {:else}
                    <li>No open findings.</li>
                {/each}
            </ul>
        </section>
    {/each}
{/if}
