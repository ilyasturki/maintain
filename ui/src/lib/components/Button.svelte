<script lang="ts">
    import type { Snippet } from 'svelte'
    import { store } from '../store.svelte.ts'

    let {
        variant = 'sub',
        small = false,
        disabled = false,
        why = '',
        onclick,
        children,
        ...rest
    }: {
        variant?: 'main' | 'sub'
        small?: boolean
        disabled?: boolean
        why?: string
        onclick?: (event: MouseEvent) => void
        children: Snippet
        [key: string]: unknown
    } = $props()
</script>

<button
    class="btn {variant}"
    class:small
    disabled={disabled || store.offline}
    title={store.offline ? 'The tool is not answering'
    : disabled ? why
    : undefined}
    {onclick}
    type="button"
    {...rest}
>
    {@render children()}
</button>

<style>
    .btn {
        min-height: 48px;
        border-radius: 6px;
        padding: 0 18px;
        font-weight: 600;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid var(--ink);
        white-space: nowrap;
    }
    .main {
        background: var(--act);
        color: var(--act-ink);
    }
    .sub {
        background: transparent;
    }
    .small {
        min-height: 36px;
        padding: 0 14px;
        font-size: 0.875rem;
    }
    .btn:active {
        transform: translateY(1px);
    }
    .btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
    }
    @media (hover: hover) {
        .sub:hover:not(:disabled) {
            background: var(--raise);
        }
        .main:hover:not(:disabled) {
            opacity: 0.88;
        }
    }
</style>
