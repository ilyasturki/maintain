<script lang="ts">
    import { type Snippet, tick, untrack } from 'svelte'
    import { OPENING, reduced, slide } from '../lib/motion.ts'
    import type { Shot, Slice } from '../lib/shots.svelte.ts'
    import Cut from './Cut.svelte'

    type Band = { key: string; at: Slice | null }
    type Props = {
        name: string
        // Where the real app opens; null when it has no address.
        url: string | null
        // Why there is no picture, when there is none.
        unseen?: string | null
        shot: Shot | null
        // The opening in the page, and where: null opens above it.
        band: Band | null
        // The piece that went up into the page, once `band` is gone.
        landed?: Slice | null
        // Room kept for the strip.
        room?: { top: number; bottom: number }
        children: Snippet
    }
    let {
        name,
        url,
        unseen = null,
        shot,
        band,
        landed = null,
        room = { top: 0, bottom: 0 },
        children,
    }: Props = $props()

    // Opened with the page itself, the band is there at once.
    const AT_ONCE = 1500

    let stage = $state<HTMLElement>()
    let over = $state<HTMLElement>()
    let under = $state<HTMLElement>()
    let hot = $state<HTMLElement>()
    let shutting = $state.raw<{ at: Slice | null } | null>(null)
    let at = $derived(band ? band.at : (shutting?.at ?? null))
    let parted = $derived(band !== null || shutting !== null)
    let whole = $derived(shot && { shot, top: 0, bottom: shot.height })

    const rect = (node: Element | null | undefined): DOMRect =>
        node?.getBoundingClientRect() ?? new DOMRect()

    function settle(top: number, height: number): void {
        const spare = innerHeight - room.bottom - room.top - height
        scrollBy(0, top - room.top - Math.max(0, spare / 2))
    }

    let last: Band | null = null
    let turn = $state(0)
    $effect.pre(() => {
        const next = band
        untrack(() => {
            const was = last
            last = next
            if (was?.key === next?.key) return
            const mine = ++turn
            const from = {
                over: rect(over),
                under: rect(under),
                hot: rect(hot),
                piece: stage?.querySelector('[data-piece]') ?? null,
                before: hot?.firstElementChild?.cloneNode(true) as
                    HTMLElement | undefined,
            }
            const piece = from.piece ? rect(from.piece) : null
            shutting = was && !next ? { at: landed ?? was.at } : null
            void tick().then(() => {
                if (mine !== turn) return
                if (next)
                    opened(from.over.top, was !== null || !from.over.width)
                else if (was) void closed(mine, { ...from, piece })
            })
        })
    })

    function opened(pageTop: number, still: boolean): void {
        stage?.querySelector('.ghost')?.remove()
        const gap = stage?.querySelector('.gap')
        const place = hot ? rect(hot) : rect(gap)
        settle(place.top, rect(gap).bottom - place.top)
        // When all cannot fit, the answer wins over the top of the page.
        const low = rect(gap).bottom - innerHeight
        if (low > 0) scrollBy(0, Math.min(low, Math.max(0, rect(gap).top)))
        stage
            ?.querySelector<HTMLElement>('.gap h1')
            ?.focus({ preventScroll: true })
        if (still || performance.now() < AT_ONCE) return
        const seam = pageTop + rect(over).height
        void slide(over, pageTop - rect(over).top)
        void slide(under, seam - rect(under).top)
    }

    type From = {
        over: DOMRect
        under: DOMRect
        hot: DOMRect
        piece: DOMRect | null
        before: HTMLElement | undefined
    }
    async function closed(mine: number, from: From): Promise<void> {
        const place = hot ? rect(hot) : new DOMRect(0, rect(under).top, 0, 0)
        settle(place.top, place.height)
        const by = from.over.bottom - rect(over).bottom
        const ghost = stage?.querySelector<HTMLElement>('.ghost')
        if (ghost) ghost.style.top = `${rect(over).bottom - rect(stage).top}px`
        if (landed && from.piece && from.before && hot && !reduced.matches)
            fly(from.before, from.piece, from.hot)
        void slide(ghost, by)
        void slide(over, by)
        await slide(under, from.under.top - rect(under).top)
        if (mine === turn) shutting = null
    }

    function fly(before: HTMLElement, piece: DOMRect, was: DOMRect): void {
        const node = hot?.firstElementChild?.cloneNode(true) as HTMLElement
        const now = rect(hot)
        const scale = piece.width / rect(hot?.firstElementChild).width
        const inset = rect(hot?.firstElementChild).left - now.left
        const flown = document.createElement('div')
        flown.className = 'fly'
        const old = flown.cloneNode() as HTMLElement
        old.append(before)
        flown.append(node)
        hot?.append(old, flown)
        void flown
            .animate(
                [
                    {
                        transform: `translate(${piece.left - now.left - inset * scale}px, ${piece.top - was.top}px) scale(${scale})`,
                    },
                    { transform: 'none' },
                ],
                { duration: 620, easing: 'cubic-bezier(0.3, 0.7, 0.1, 1)' },
            )
            .finished.catch(() => {})
            .then(() => {
                old.remove()
                flown.remove()
            })
    }

    function leave(node: Element): { duration: number } {
        node.classList.add('ghost')
        node.setAttribute('aria-hidden', 'true')
        node.toggleAttribute('inert', true)
        return { duration: reduced.matches || band ? 0 : OPENING }
    }
</script>

<div
    class="stage"
    class:parted
    bind:this={stage}
    style:padding-top="{room.top}px"
    style:padding-bottom="{room.bottom}px"
>
    <div
        class="over"
        bind:this={over}
        style:background={(at?.shot ?? shot)?.ground}
        inert={parted}
    >
        {#if at}
            <Cut
                slice={{ ...at, top: 0, bottom: at.top }}
                dim={band !== null}
            />
            <div class="hot" bind:this={hot}><Cut slice={at} /></div>
        {:else if whole && !parted}
            <Cut slice={whole} />
        {:else if !whole}
            <div class="wide blank" class:dim={band !== null}>
                <p class="big" class:long={name.length > 40}>{name}</p>
                {#if unseen}<p>{unseen}</p>{/if}
            </div>
        {/if}
        {#if url && !parted}
            <a href={url} target="_blank" rel="noreferrer">
                <span class="sr">Open {name}</span>
            </a>
        {/if}
    </div>
    {#each band ? [turn] : [] as key (key)}
        <section class="gap" out:leave>{@render children()}</section>
    {/each}
    {#if parted && (at || whole)}
        <div
            class="under"
            bind:this={under}
            style:background={(at?.shot ?? shot)?.ground}
            inert
        >
            {#if at}
                <Cut
                    slice={{ ...at, top: at.bottom, bottom: at.shot.height }}
                    dim={band !== null}
                />
            {:else if whole}
                <Cut slice={whole} dim={band !== null} />
            {/if}
        </div>
    {/if}
</div>

<style>
    .stage {
        position: relative;
        display: flex;
        flex-direction: column;
        min-height: 100dvh;
        overflow-x: clip;
    }
    .stage > :last-child {
        flex: 1 0 auto;
    }
    .over,
    .under {
        position: relative;
        background: var(--paper);
        color: var(--on-paper);
    }
    .over {
        z-index: 3;
    }
    .under {
        z-index: 2;
    }
    .parted .over {
        box-shadow:
            0 7px 16px var(--cast),
            0 1px 2px var(--cast);
    }
    .parted .under {
        box-shadow:
            0 -3px 9px var(--cast),
            0 -1px 1px var(--cast);
    }
    .gap {
        position: relative;
        z-index: 1;
        background: var(--ground);
    }
    .stage > :global(.ghost) {
        position: absolute;
        inset-inline: 0;
        flex: none;
    }
    .hot {
        position: relative;
    }
    .hot :global(.fly) {
        position: absolute;
        inset: 0;
        transform-origin: 0 0;
    }
    .hot :global(.fly + .fly) {
        z-index: 1;
        box-shadow: 0 12px 26px -6px var(--cast);
    }
    a {
        position: absolute;
        inset: 0;
    }
    .blank {
        padding-block: 34px;
        transition: opacity 0.4s;
    }
    .blank p + p {
        margin-top: 12px;
        max-width: 32em;
    }
    .blank.dim {
        opacity: 0.45;
    }
    a:focus-visible {
        outline: 4px solid var(--ground);
        outline-offset: -4px;
        box-shadow: inset 0 0 0 6px var(--ink);
    }
    @media (hover: hover) {
        a:hover {
            outline: 4px solid var(--ground);
            outline-offset: -4px;
        }
    }
</style>
