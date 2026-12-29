<script lang="ts">
    import type { Slice } from '../lib/shots.svelte.ts'

    type Props = { slice: Slice; dim?: boolean; label?: string }
    let { slice, dim = false, label }: Props = $props()

    const WIDEST = 1.6

    let { shot, top, bottom } = $derived(slice)
    let height = $derived(bottom - top)
</script>

{#if height > 0}
    <div
        class="cut"
        class:dim
        role={label ? 'img' : undefined}
        aria-label={label}
        style:aspect-ratio="{shot.width} / {height}"
        style:max-width="{slice.widest ?? shot.width * WIDEST}px"
    >
        <img src={shot.image} alt="" style:top="{(-top / height) * 100}%" />
    </div>
{/if}

<style>
    .cut {
        position: relative;
        overflow: hidden;
        margin-inline: auto;
    }
    img {
        position: absolute;
        left: 0;
        width: 100%;
        transition: opacity 0.4s;
    }
    .dim img {
        opacity: 0.32;
    }
</style>
