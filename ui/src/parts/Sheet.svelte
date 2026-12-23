<script lang="ts">
    import type { Snippet } from 'svelte'
    import { closeSheet } from '../lib/router.svelte.ts'

    type Props = { title: string; wide?: boolean; children: Snippet }
    let { title, wide = false, children }: Props = $props()

    let dialog = $state<HTMLDialogElement>()
    $effect(() => {
        const opener = document.activeElement
        const root = document.documentElement
        root.style.setProperty(
            '--bar',
            `${innerWidth - root.getBoundingClientRect().width}px`,
        )
        dialog?.showModal()
        dialog?.querySelector<HTMLElement>('[data-first]')?.focus()
        return () => {
            if (opener instanceof HTMLElement)
                opener.focus({ preventScroll: true })
        }
    })
    const outside = (event: MouseEvent): void => {
        if (event.target === dialog) closeSheet()
    }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog
    bind:this={dialog}
    class:wide
    aria-labelledby="sheet-title"
    onclick={outside}
    oncancel={(event) => {
        event.preventDefault()
        closeSheet()
    }}
>
    <div class="body">
        <div class="head">
            <h2 id="sheet-title">{title}</h2>
            <button class="lnk" onclick={closeSheet}>Close</button>
        </div>
        {@render children()}
    </div>
</dialog>

<style>
    dialog {
        border: 0;
        background: var(--raised);
        color: var(--ink);
        width: 100%;
        max-width: 100%;
        max-height: min(80dvh, 640px);
        margin: auto 0 0;
        border-radius: 14px 14px 0 0;
        overscroll-behavior: contain;
        box-shadow: 0 -12px 40px -20px oklch(0 0 0 / 0.5);
    }
    .body {
        padding: 22px 24px calc(28px + env(safe-area-inset-bottom));
    }
    dialog::backdrop {
        background: oklch(0.13 0.03 262 / 0.55);
    }
    dialog[open] {
        animation: up 0.24s cubic-bezier(0.32, 0.72, 0, 1);
    }
    @keyframes up {
        from {
            transform: translateY(24px);
            opacity: 0;
        }
    }
    .head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 16px;
        margin-bottom: 8px;
    }
    .head button {
        min-height: 44px;
        text-decoration: none;
        flex: none;
    }
    @media (min-width: 700px) {
        dialog {
            width: 440px;
            max-height: 100dvh;
            height: 100dvh;
            margin: 0 0 0 auto;
            border-radius: 0;
        }
        .wide {
            width: min(1100px, 92vw);
        }
        .body {
            padding: 28px 32px;
        }
    }
</style>
