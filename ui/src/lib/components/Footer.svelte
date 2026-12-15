<script lang="ts">
    import { setGlobalPause } from '../api.ts'
    import { refreshShared, store } from '../store.svelte.ts'
    import { showToast } from '../toast.svelte.ts'
    import { timeOf, usd } from '../words.ts'
    import Switch from './Switch.svelte'

    const footer = $derived(store.inbox?.footer)

    async function toggle(paused: boolean) {
        try {
            await setGlobalPause(paused)
        } catch (error) {
            showToast(error instanceof Error ? error.message : String(error))
        }
        await refreshShared()
    }
</script>

{#if footer}
    <footer>
        <div class="facts num">
            <span>
                Scanned {timeOf(footer.lastScan)}{footer.nextScan ?
                    `, next ${timeOf(footer.nextScan)}`
                :   ''}
            </span>
            <span>Agents today: {usd(footer.spendToday)}</span>
        </div>
        <div class="pause">
            <Switch
                checked={footer.paused}
                label="Pause everything"
                onchange={toggle}
            />
            <div>
                <div>{footer.paused ? 'Paused' : 'Pause everything'}</div>
                <div class="faint">
                    {footer.paused ?
                        'Nothing scans, fixes or merges until you resume.'
                    :   'Stops scans, fixes and merges. Findings stay.'}
                </div>
            </div>
        </div>
    </footer>
{/if}

<style>
    footer {
        margin-top: var(--s6);
        display: grid;
        gap: var(--s3);
        color: var(--ink3);
        font-size: 0.8125rem;
    }
    .facts {
        display: grid;
        gap: 2px;
    }
    .pause {
        display: flex;
        gap: 12px;
        align-items: center;
        color: var(--ink2);
        font-size: 0.9375rem;
    }
    @media (min-width: 900px) {
        footer {
            grid-template-columns: 1fr auto;
            align-items: end;
        }
        .facts {
            grid-auto-flow: column;
            justify-content: start;
            gap: 28px;
        }
    }
</style>
