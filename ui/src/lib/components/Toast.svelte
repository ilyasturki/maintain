<script lang="ts">
    import { hideToast, toast } from '../toast.svelte.ts'

    async function undo() {
        const action = toast.undo
        hideToast()
        await action?.()
    }
</script>

<div class="toast" class:open={toast.open} role="status" aria-live="polite">
    <span>{toast.message}</span>
    {#if toast.undo}
        <button type="button" onclick={undo} tabindex={toast.open ? 0 : -1}>
            Undo
        </button>
    {/if}
</div>

<style>
    .toast {
        position: fixed;
        left: 50%;
        bottom: calc(16px + env(safe-area-inset-bottom));
        transform: translate(-50%, 24px);
        opacity: 0;
        pointer-events: none;
        background: var(--act);
        color: var(--act-ink);
        border-radius: 6px;
        padding: 0 6px 0 16px;
        min-height: 48px;
        display: flex;
        align-items: center;
        gap: 12px;
        max-width: calc(100vw - 32px);
        transition:
            transform 0.2s ease-out,
            opacity 0.2s ease-out;
        z-index: 20;
    }
    .open {
        transform: translate(-50%, 0);
        opacity: 1;
        pointer-events: auto;
    }
    button {
        min-height: 44px;
        padding: 0 12px;
        text-decoration: underline;
        text-underline-offset: 3px;
        font-weight: 600;
    }
</style>
