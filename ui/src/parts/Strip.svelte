<script lang="ts">
    import { type Snippet, tick, untrack } from 'svelte'
    import { BRAND } from '../../../src/core/brand.ts'
    import { desk, reduced } from '../lib/motion.ts'

    type Props = {
        // Out of the way while the page is open.
        gone: boolean
        // Names the sheet that is up; null when none is.
        open: string | null
        bar: Snippet
        sheet: Snippet
        close: () => void
        height?: number
        // How far the sheet pushes the page.
        lifted?: number
    }
    let {
        gone,
        open,
        bar,
        sheet,
        close,
        height = $bindable(0),
        lifted = $bindable(0),
    }: Props = $props()

    let dock = $state<HTMLElement>()
    let body = $state<HTMLElement>()
    let from = 0
    let opener = ''

    $effect.pre(() => {
        const next = open
        untrack(() => {
            const tall = body?.offsetHeight ?? 0
            if (next && !body)
                opener = document.activeElement?.textContent ?? ''
            from = tall
        })
    })
    $effect(() => {
        const up = open !== null
        const past = from
        void tick().then(() => {
            const tall = body?.offsetHeight ?? 0
            if (!desk.matches) slideDock(tall - past)
            else if (tall > past) unroll(tall - past)
            if (up) {
                body?.scrollTo(0, 0)
                const first =
                    body?.querySelector<HTMLElement>('[data-first]')
                    ?? body?.querySelector('h1')
                first?.focus({ preventScroll: true })
            } else if (past && !gone) {
                // The bar was drawn anew: its button is known by its words.
                const all = [...(dock?.querySelectorAll('button') ?? [])]
                const back = all.find((one) => one.textContent === opener)
                ;(back ?? all[0])?.focus({ preventScroll: true })
            }
        })
    })
    const EASE = { duration: 500, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
    function slideDock(by: number): void {
        if (by === 0 || reduced.matches) return
        dock?.animate(
            [{ transform: `translateY(${by}px)` }, { transform: 'none' }],
            EASE,
        )
    }
    const unroll = (by: number): void => {
        if (reduced.matches) return
        dock?.animate(
            [
                { clipPath: `inset(0 0 ${by}px)` },
                { clipPath: 'inset(0 0 -20px)' },
            ],
            EASE,
        )
    }
</script>

<svelte:window
    onkeydown={(event) => {
        if (event.key === 'Escape' && open && !event.defaultPrevented) close()
    }}
/>

<div class="dock" class:gone inert={gone} bind:this={dock}>
    <div class="bar" bind:offsetHeight={height}>
        {#if open}
            <span class="name"><i class="mark"></i>{BRAND}</span>
            <button class="btn" onclick={close}>Back to the app</button>
        {:else}
            {@render bar()}
        {/if}
    </div>
    {#if open}
        <div
            class="sheet"
            role="dialog"
            aria-labelledby="sheet-title"
            bind:this={body}
            bind:offsetHeight={() => lifted, (value) => (lifted = value ?? 0)}
        >
            <div class="wide">
                <div class="in">{@render sheet()}</div>
            </div>
        </div>
    {/if}
</div>

<style>
    .dock {
        position: fixed;
        inset: auto 0 0;
        z-index: 10;
        background: var(--ground);
        transition:
            transform 0.5s var(--slide),
            visibility 0.5s;
    }
    .dock::before {
        content: '';
        position: absolute;
        inset: 0 0 auto;
        height: 10px;
        background: linear-gradient(var(--cast), transparent);
        opacity: 0.7;
        pointer-events: none;
    }
    .gone {
        transform: translateY(110%);
        visibility: hidden;
    }
    .bar {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 72px;
        padding: 12px var(--side) calc(12px + env(safe-area-inset-bottom));
    }
    .bar .name {
        flex: 1;
    }
    .bar :global(.btn) {
        flex: none;
        min-width: 64px;
        padding-inline: 14px;
    }
    .sheet {
        max-height: min(76dvh, 680px);
        overflow: auto;
        overscroll-behavior: contain;
        padding: 6px 0 34px;
    }
    .sheet :global(.big) {
        font-size: clamp(1.8125rem, 3.4vw, 2.75rem);
    }
    .sheet :global(.big.long) {
        font-size: 1.5rem;
    }
    @media (min-width: 701px) {
        .dock {
            inset: 0 0 auto;
        }
        .dock::before {
            inset: auto 0 0;
            transform: scaleY(-1);
        }
        .gone {
            transform: translateY(-130%);
        }
        .bar {
            max-width: 1128px;
            margin: auto;
        }
        .in {
            max-width: 680px;
        }
    }
    @media (max-width: 360px) {
        .bar {
            gap: 7px;
        }
        .bar :global(.btn) {
            min-width: 0;
            padding-inline: 10px;
            font-size: 1.0625rem;
        }
    }
</style>
