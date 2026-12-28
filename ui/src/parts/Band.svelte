<script lang="ts">
    import type { Snippet } from 'svelte'
    import { BRAND } from '../../../src/core/brand.ts'
    import type { Slice } from '../lib/shots.svelte.ts'
    import { stop } from '../lib/words.ts'
    import Piece from './Piece.svelte'

    type Press = { label: string; act: () => void }
    type Props = {
        title: string
        // What is said under the title, then what can be written or chosen.
        children?: Snippet
        // Hangs from the page: leaves things as they are.
        no?: Press | null
        // Hangs from the piece, or stands under the words when there is none.
        yes?: Press | null
        // More buttons, after yes when it stands under the words.
        more?: Snippet
        piece?: { slice: Slice; label: string; out?: boolean } | null
        busy?: boolean
        error?: string | null
        dry?: boolean
    }
    let {
        title,
        children,
        no = null,
        yes = null,
        more,
        piece = null,
        busy = false,
        error = null,
        dry = false,
    }: Props = $props()
</script>

<div class="band" class:has={piece}>
    <div class="wide">
        <div class="first">
            <span class="name">
                <i class="mark"></i>{BRAND}{dry ? ', dry run' : ''}
            </span>
            {#if no}
                <button class="btn hang" disabled={busy} onclick={no.act}>
                    {no.label}
                </button>
            {/if}
        </div>
        <h1 class="big" class:long={title.length > 70} tabindex="-1">
            {title}
        </h1>
        <div class="say">{@render children?.()}</div>
        {#if (yes && !piece) || more}
            <div class="btns">
                {#if yes && !piece}
                    <button
                        class="btn main yes"
                        disabled={busy}
                        onclick={yes.act}
                    >
                        {yes.label}
                    </button>
                {/if}
                {@render more?.()}
            </div>
        {/if}
        {#if error}<p class="wrong" role="alert">{stop(error)}</p>{/if}
    </div>
    {#if piece}<Piece {...piece} {yes} {busy} />{/if}
</div>

<style>
    .band {
        padding-bottom: 34px;
    }
    .has {
        padding-bottom: 36px;
    }
    .first {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        min-height: 62px;
    }
    .name {
        padding-top: 17px;
    }
    .hang {
        border-top: 0;
        border-radius: 0 0 6px 6px;
        min-width: 128px;
    }
    .say :global(p) {
        margin-top: 10px;
        max-width: 36em;
        font-size: 1.25rem;
        line-height: 1.35;
        text-wrap: pretty;
    }
    .yes {
        min-width: 210px;
        min-height: 54px;
        font-size: 1.25rem;
    }
    @media (max-width: 700px) {
        .band {
            padding-bottom: 26px;
        }
        .first {
            min-height: 56px;
        }
        .say :global(p) {
            margin-top: 7px;
            font-size: 1.125rem;
            line-height: 1.3;
        }
        .yes {
            width: 100%;
        }
    }
    @media (max-width: 360px), (max-height: 600px) {
        .band {
            padding-bottom: 18px;
        }
        .first {
            min-height: 50px;
        }
        .name {
            padding-top: 14px;
        }
        .hang {
            min-height: 42px;
        }
    }
</style>
