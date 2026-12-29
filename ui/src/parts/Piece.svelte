<script lang="ts">
    import type { Slice } from '../lib/shots.svelte.ts'
    import Cut from './Cut.svelte'

    type Props = {
        slice: Slice
        label: string
        // What was taken out of the page, rather than what would go in.
        out?: boolean
        yes?: { label: string; act: () => void } | null
        busy?: boolean
    }
    let {
        slice,
        label,
        out = false,
        yes = null,
        busy = false,
    }: Props = $props()
</script>

<div
    class="offer"
    class:out
    style:max-width={slice.widest ? `${slice.widest}px` : undefined}
>
    <div class="piece" style:background={slice.shot.ground} data-piece>
        <Cut {slice} {label} />
    </div>
    {#if yes}
        <button class="btn main" disabled={busy} onclick={yes.act}>
            {yes.label}
        </button>
    {/if}
</div>

<style>
    .offer {
        max-width: 1128px;
        margin: 26px auto 0;
    }
    .piece {
        box-shadow:
            0 14px 28px -6px var(--cast),
            0 3px 7px var(--cast);
    }
    .out .piece :global(img) {
        opacity: 0.5;
    }
    .btn {
        display: flex;
        margin-left: auto;
        min-width: 210px;
        min-height: 54px;
        border: 0;
        border-top: 3px solid var(--ground);
        border-radius: 0 0 6px 6px;
        font-size: 1.25rem;
    }
    @media (max-width: 1176px) {
        .offer {
            margin-inline: 12px;
        }
    }
    @media (max-width: 700px) {
        .offer {
            margin-top: 18px;
        }
        .btn {
            width: 100%;
        }
    }
</style>
