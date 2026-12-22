<script lang="ts">
    let { href, label }: { href: string; label: string } = $props()
</script>

<a class="back" {href}>
    <svg
        viewBox="0 0 8 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        aria-hidden="true"
    >
        <path d="M6.5 1 1.5 6l5 5" />
    </svg><span>{label}</span>
</a>
