<script lang="ts">
    let { command }: { command: string } = $props()
    let copied = $state(false)
    async function copy(): Promise<void> {
        try {
            await navigator.clipboard.writeText(command)
        } catch {
            return
        }
        copied = true
        setTimeout(() => (copied = false), 2000)
    }
</script>

<div>
    <code>{command}</code>
    <button class="tap" onclick={copy}>{copied ? 'Copied' : 'Copy'}</button>
</div>

<style>
    div {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        margin-top: 14px;
        padding: 10px 0 8px;
        border-block: 1.5px solid var(--ink);
    }
    button {
        flex: none;
        min-width: 3.6em;
        text-align: right;
        margin: 0;
    }
</style>
