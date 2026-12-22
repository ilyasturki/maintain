<script lang="ts">
    import { posterOf } from '../lib/poster.ts'

    let { name }: { name: string } = $props()
    let poster = $derived(posterOf(name))
</script>

<svg
    viewBox="0 0 400 300"
    preserveAspectRatio="xMidYMid slice"
    aria-hidden="true"
>
    <rect width="400" height="300" fill={poster.ground} />
    {#if poster.shape === 0}
        <circle cx="286" cy="112" r="132" fill={poster.form} />
        <rect y="232" width="400" height="68" fill={poster.deep} />
    {:else if poster.shape === 1}
        <path d="M400 0H300V75H200V150H100V225H0V300H400Z" fill={poster.form} />
        <path d="M400 150H300V225H200V300H400Z" fill={poster.deep} />
    {:else if poster.shape === 2}
        <path d="M170 300V150a115 115 0 0 1 230 0V300Z" fill={poster.form} />
        <path d="M225 300V165a60 60 0 0 1 120 0V300Z" fill={poster.deep} />
    {:else if poster.shape === 3}
        <path d="M400 0V300H0Z" fill={poster.form} />
        <path d="M400 150V300H200Z" fill={poster.deep} />
    {:else if poster.shape === 4}
        <path d="M200 0H250V300H200ZM300 0H350V300H300Z" fill={poster.form} />
        <path d="M250 0H300V300H250ZM350 0H400V300H350Z" fill={poster.deep} />
    {:else if poster.shape === 5}
        <ellipse cx="300" cy="300" rx="240" ry="190" fill={poster.form} />
        <ellipse cx="70" cy="330" rx="230" ry="130" fill={poster.deep} />
    {:else}
        <path
            d="M200 0H400A200 200 0 0 1 200 200ZM200 200H400A200 200 0 0 1 200 400Z"
            fill={poster.form}
        />
        <path d="M0 200H200A200 200 0 0 1 0 400Z" fill={poster.deep} />
    {/if}
    <text x="26" y="268" fill={poster.ink}>{poster.letters}</text>
</svg>

<style>
    svg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        display: block;
    }
    text {
        font-size: 178px;
        font-weight: 500;
        letter-spacing: -0.05em;
    }
</style>
