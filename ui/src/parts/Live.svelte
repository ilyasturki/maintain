<script lang="ts">
    import type { LiveEvent } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { stop } from '../lib/words.ts'

    let { id }: { id: string } = $props()

    const FEW = 3
    let lines = $state.raw<{ id: number; sentence: string }[]>([])
    $effect(() => {
        const source = new EventSource(`/api/changes/${on(id)}/live?after=0`)
        source.addEventListener('message', (message) => {
            const event = JSON.parse(message.data as string) as LiveEvent
            if (['state', 'done', 'step'].includes(event.kind)) return
            if (lines.at(-1)?.sentence === event.sentence) return
            lines = [...lines, event].slice(-FEW)
        })
        return () => source.close()
    })
</script>

<ul aria-label="What it is doing">
    {#each lines as line (line.id)}<li>{stop(line.sentence)}</li>{/each}
</ul>

<style>
    ul {
        margin-top: 10px;
        color: var(--soft);
    }
</style>
