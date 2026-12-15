<script lang="ts">
    let { name }: { name: 'check' | 'cross' | 'dash' } = $props()
</script>

<svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
>
    {#if name === 'check'}<path d="M3 8.5l3.2 3L13 4.5" />
    {:else if name === 'cross'}<path d="M4 4l8 8M12 4l-8 8" />
    {:else}<path d="M4 8h8" />{/if}
</svg>
