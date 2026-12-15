<script lang="ts">
    let {
        tone = 'wait',
        children,
    }: { tone?: 'wait' | 'pass' | 'bad'; children: import('svelte').Snippet } =
        $props()
</script>

<span class="tag {tone}">{@render children()}</span>

<style>
    .tag {
        display: inline-block;
        padding: 1px 8px;
        border-radius: 3px;
        font-size: 0.75rem;
        font-weight: 600;
        line-height: 1.5;
    }
    .wait {
        background: var(--wait-bg);
        color: var(--wait);
    }
    .pass {
        background: var(--pass-bg);
        color: var(--pass);
    }
    .bad {
        background: var(--bad-bg);
        color: var(--bad);
    }
</style>
