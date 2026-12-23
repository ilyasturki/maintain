<script lang="ts">
    import type { Home } from '../../../src/api/product.ts'
    import { limitLine } from '../lib/words.ts'

    let { home }: { home: Home } = $props()

    let parts = $derived([
        [
            'What it does alone',
            'It looks over each app and does the job you chose for it. It checks every change before showing it to you.',
        ],
        [
            'What it asks you',
            'Your yes before a change goes online, unless you allow more on the app’s page. An answer, when the choice is yours.',
        ],
        [
            'When it stops',
            `${limitLine(home.ai)} By itself, it also makes ${home.triesADay} tries a day at most. You can also pause one app, or everything. Your apps stay online.`,
        ],
        [
            'How to undo',
            'Within a week, open the app, then What was done, and press Undo. The app goes back to how it was before that change, and keeps the later ones. When they need it, nothing is undone and the page says why.',
        ],
    ])
</script>

<dl>
    {#each parts as [name, line] (name)}
        <dt>{name}</dt>
        <dd class="q">{line}</dd>
    {/each}
</dl>

<style>
    dt {
        padding-top: 14px;
        border-top: 1px solid var(--line);
        font-weight: 500;
    }
    dd {
        margin: 4px 0 16px;
        text-wrap: pretty;
    }
</style>
