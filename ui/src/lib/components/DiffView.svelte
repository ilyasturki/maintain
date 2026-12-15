<script lang="ts">
    import type { FileDiff } from '../../../../src/api/types.ts'
    import { loadDiff } from '../api.ts'
    import { live } from '../live.svelte.ts'
    import { plural } from '../words.ts'

    let { id }: { id: string } = $props()
    const LIMIT = 200

    const diff = live(
        () => loadDiff(id),
        () => id,
    )
    let shown = $state<Record<string, boolean>>({})

    const lines = (file: FileDiff) => file.patch.split('\n')
    const long = (file: FileDiff) => lines(file).length > LIMIT
    const open = (file: FileDiff) => !long(file) || shown[file.path] === true

    function kind(line: string): string {
        if (line.startsWith('@@')) return 'hunk'
        if (line.startsWith('+')) return 'add'
        if (line.startsWith('-')) return 'rem'
        return 'ctx'
    }
</script>

{#if diff.data}
    {#if diff.data.available && diff.data.files.length > 0}
        {#each diff.data.files as file (file.path)}
            <section class="file" data-file={file.path}>
                <h4 class="mono">
                    <span class="p">{file.path}</span>
                    <span class="add">+{file.added}</span>
                    <span class="rem">-{file.removed}</span>
                </h4>
                {#if open(file)}
                    <div class="patch mono">
                        {#each lines(file) as line, index (index)}
                            <div class="l {kind(line)}">{line || ' '}</div>
                        {/each}
                    </div>
                {/if}
                {#if long(file)}
                    <button
                        class="fold"
                        type="button"
                        aria-expanded={open(file)}
                        onclick={() => (shown[file.path] = !open(file))}
                    >
                        {open(file) ? 'Hide the lines' : (
                            `Show ${plural(lines(file).length, 'line')}`
                        )}
                    </button>
                {/if}
            </section>
        {/each}
    {:else}
        <p class="muted">{diff.data.reason ?? 'No change to show.'}</p>
    {/if}
{:else if diff.error}
    <p class="muted">{diff.error}</p>
{/if}

<style>
    .file {
        margin-top: 12px;
        border: 1px solid var(--rule);
        border-radius: 4px;
        background: var(--raise);
    }
    h4 {
        display: flex;
        gap: 12px;
        padding: 8px 10px;
        font-weight: 600;
        border-bottom: 1px solid var(--rule);
    }
    .p {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
    }
    h4 .add {
        color: var(--pass);
    }
    h4 .rem {
        color: var(--bad);
    }
    .patch {
        padding: 6px 0;
        font-size: 0.78rem;
        line-height: 1.5;
    }
    .l {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        padding: 0 10px;
    }
    .l.add {
        background: var(--pass-bg);
    }
    .l.rem {
        background: var(--bad-bg);
    }
    .hunk {
        color: var(--ink3);
    }
    .fold {
        display: block;
        width: 100%;
        min-height: 44px;
        text-align: left;
        padding: 0 10px;
        text-decoration: underline;
        text-underline-offset: 3px;
    }
</style>
