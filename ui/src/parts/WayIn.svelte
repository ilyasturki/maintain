<script lang="ts">
    import type {
        EngineChoice,
        WayIn,
        WaysIn,
    } from '../../../src/api/product.ts'
    import { stop } from '../lib/words.ts'
    import Command from './Command.svelte'
    import KeyForm from './KeyForm.svelte'
    import SignIn from './SignIn.svelte'

    type Props = {
        way: WayIn
        ways: WaysIn
        engines: EngineChoice[]
        done: () => void
    }
    let { way, ways, engines, done }: Props = $props()
    let engine = $derived(
        engines.find(
            (each) => each.engine === (way === 'claude' ? 'claude' : 'codex'),
        ),
    )
</script>

{#if way === 'key'}
    <KeyForm dailyUsd={ways.dailyUsd} {done} />
{:else if engine?.installed}
    <SignIn {way} {done} />
{:else if engine}
    <p role="status">
        {stop(engine.problem?.sentence ?? 'It is not installed')}
        {ways.hosted ? 'The person who runs this has to install it.'
        : engine.problem?.command ?
            'Run this in a terminal. This page sees it by itself.'
        :   ''}
    </p>
    {#if engine.problem?.command}
        <Command command={engine.problem.command} />
    {/if}
{/if}

<style>
    p {
        margin-top: 10px;
        text-wrap: pretty;
    }
</style>
