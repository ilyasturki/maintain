<script lang="ts">
    import type { GitHub } from '../../../src/api/product.ts'
    import { post } from '../lib/api.ts'
    import { comeBack } from '../lib/kept.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = { github: GitHub; changed: () => Promise<unknown> }
    let { github, changed }: Props = $props()
    let open = $derived(github.state === 'connected')

    const act = new Action()
    const connect = () =>
        act.run(async () => {
            const { url } = await post<'/api/github/connect'>(
                '/api/github/connect',
                null,
            )
            if (!url) return changed()
            comeBack.keep()
            // The browser's own Back, on a page it kept in memory.
            addEventListener('pageshow', () => comeBack.take(), { once: true })
            location.assign(url)
        })
</script>

{#if github.sentence && (github.state !== 'none' || !github.canConnect)}
    <p role="status">{stop(github.sentence)}</p>
{/if}
{#if !open && github.canConnect}
    {#if github.state === 'none'}
        <p>
            They will show you a page. Choose your app and allow it there, so
            repairs can reach it.
        </p>
    {/if}
    <div class="btns">
        <button class="btn main" disabled={act.busy} onclick={connect}>
            Connect GitHub
        </button>
    </div>
{/if}
{#if github.manage}
    <div class="btns">
        <a
            class="btn"
            class:main={github.uncovered.length > 0 || !open}
            href={github.manage}
            target="_blank"
            rel="noreferrer"
        >
            Choose apps on GitHub
        </a>
    </div>
{/if}
{#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}

<style>
    p {
        margin-top: 10px;
        text-wrap: pretty;
    }
</style>
