<script lang="ts" module>
    export type Look = 'bright' | 'clear' | 'dimmed' | 'closed'
</script>

<script lang="ts">
    import type { Change } from '../../../src/api/product.ts'
    import Poster from './Poster.svelte'

    type Props = {
        name: string
        picture: string | null
        look: Look
        calls?: boolean
        shape?: number | undefined
        // In a wall, every pane is as high as its neighbours.
        even?: boolean
        alt?: string
        pane?: string | undefined
        spot?: Change['spot']
    }
    let {
        name,
        picture,
        look,
        calls = false,
        shape = $bindable(),
        even = false,
        alt = '',
        pane,
        spot = null,
    }: Props = $props()

    let broken = $state<string | null>(null)
    let pictured = $derived(picture !== null && picture !== broken)
</script>

<span
    class="glass {look}"
    class:calls
    class:plain={!pictured}
    style:view-transition-name={pane}
>
    <span class="hole">
        <span
            class="pane"
            class:part={spot}
            style:aspect-ratio={spot?.ratio ?? (even ? undefined : shape)}
        >
            {#if pictured}
                <img
                    src={picture}
                    {alt}
                    class:close={spot}
                    style:width={spot && `${100 / spot.width}%`}
                    style:left={spot && `${(-100 * spot.x) / spot.width}%`}
                    style:top={spot
                        && `${(-100 * spot.y * spot.ratio) / spot.width}%`}
                    draggable="false"
                    onload={(event) => {
                        const img = event.currentTarget as HTMLImageElement
                        const ratio = img.naturalWidth / img.naturalHeight
                        shape = ratio < 0.8 ? 1.6 : Math.min(1.6, ratio)
                    }}
                    onerror={() => (broken = picture)}
                />
            {:else}
                <Poster {name} />
            {/if}
            <span class="veil"></span>
            <span class="shut"></span>
        </span>
    </span>
    <span class="sill"></span>
</span>

<style>
    .glass,
    .hole,
    .pane,
    .sill {
        display: block;
    }
    .hole {
        position: relative;
        padding: var(--gap, 6px);
        background: var(--reveal);
        border-radius: 3px;
        box-shadow:
            inset 0 5px 7px -3px var(--reveal-shade),
            inset 3px 0 5px -3px var(--reveal-shade);
    }
    .pane {
        position: relative;
        aspect-ratio: 4/3;
        width: 100%;
        overflow: hidden;
        container-type: inline-size;
        box-shadow: 0 0 0 1.5px var(--frame);
        border-radius: 1px;
        background: var(--frame);
        transition: box-shadow 0.15s;
    }
    .part {
        background: var(--reveal);
    }
    .pane::after {
        content: '';
        position: absolute;
        inset: 0;
        z-index: 3;
        pointer-events: none;
        box-shadow: inset 0 3px 5px -1px oklch(0.15 0.03 260 / 0.3);
    }
    img {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: top;
    }
    img.close {
        inset: auto;
        height: auto;
    }
    .veil {
        position: absolute;
        inset: 0;
        z-index: 2;
        background: var(--rest);
        opacity: 0;
        transition: opacity 0.5s;
    }
    .plain .veil {
        background: var(--rest-plain);
    }
    .dimmed .veil {
        opacity: 1;
    }
    .shut {
        position: absolute;
        inset: 0;
        z-index: 2;
        transform: translateY(-102%);
        transition: transform 0.55s cubic-bezier(0.77, 0, 0.175, 1);
        background: repeating-linear-gradient(
            180deg,
            var(--slat-hi) 0,
            var(--slat) 3.4cqw,
            var(--slat-lo) 3.9cqw,
            var(--slat-hi) 4.2cqw
        );
        box-shadow: 0 4px 8px oklch(0 0 0 / 0.3);
    }
    .shut::after {
        content: '';
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 3.4cqw;
        background: var(--slat-lo);
    }
    .closed .shut {
        transform: none;
    }
    .sill {
        height: 5px;
        margin: 0 -5px;
        background: var(--sill);
        border-radius: 1px;
        box-shadow: 0 4px 6px -2px var(--sill-shade);
        position: relative;
    }
    .bright .sill::after {
        content: '';
        position: absolute;
        left: -3%;
        right: -3%;
        top: 5px;
        height: 46px;
        background: radial-gradient(
            50% 100% at 50% 0,
            var(--spill),
            transparent
        );
        pointer-events: none;
    }
    .calls .pane {
        box-shadow: 0 0 0 3px var(--call);
    }
    @media (hover: hover) {
        :global(a:hover) > .glass:not(.calls) .pane {
            box-shadow: 0 0 0 2px var(--ink);
        }
    }
</style>
