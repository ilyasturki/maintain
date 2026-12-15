<script lang="ts">
    import { confirmation } from '../lib/confirm.svelte.ts'
    import type { FindingDetail } from '../../../src/api/types.ts'
    import { approve, perform } from '../lib/actions.ts'
    import { loadFinding } from '../lib/api.ts'
    import Button from '../lib/components/Button.svelte'
    import Checks from '../lib/components/Checks.svelte'
    import DiffView from '../lib/components/DiffView.svelte'
    import Evidence from '../lib/components/Evidence.svelte'
    import Footer from '../lib/components/Footer.svelte'
    import ReasonField from '../lib/components/ReasonField.svelte'
    import Tag from '../lib/components/Tag.svelte'
    import { live } from '../lib/live.svelte.ts'
    import { go } from '../lib/router.svelte.ts'
    import { store } from '../lib/store.svelte.ts'
    import {
        STATE_NAMES,
        WATCHER_NAMES,
        ago,
        checksLine,
        groupEvents,
        pendingLine,
        usd,
        whenOf,
    } from '../lib/words.ts'

    let { id }: { id: string } = $props()
    let barHeight = $state(80)

    const found = live(
        () => loadFinding(id),
        () => id,
    )
    const finding = $derived<FindingDetail | null>(found.data?.finding ?? null)
    let asking = $state<'reject' | 'undo' | 'dismiss' | null>(null)
    let busy = $state(false)

    const attempts = $derived(finding?.attemptLog ?? [])
    const latestDiff = $derived(
        attempts.toReversed().find((a) => a.diff)?.diff ?? null,
    )
    const latestProofs = $derived(
        attempts.toReversed().find((a) => a.proofs.length > 0)?.proofs ?? [],
    )
    const calm = $derived(finding?.state === 'merged')
    const cost = $derived(
        attempts.some((a) => a.costUsd !== null) ?
            attempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0)
        :   null,
    )
    const agent = $derived(
        finding?.fix === 'agent' || attempts.some((a) => a.how === 'agent'),
    )
    const idea = $derived(finding?.fix === 'feature')
    const building = $derived(idea && finding?.state === 'open')
    const closeDismiss = $derived(
        finding
            && ['queued', 'fixing', 'gave_up', 'reverted'].includes(
                finding.state,
            ),
    )
    const tone = $derived(
        finding?.state === 'merged' ? 'pass'
        : finding?.state === 'gave_up' ? 'bad'
        : 'wait',
    )

    $effect(() => {
        void id
        asking = null
    })

    async function run(
        action:
            | 'approve'
            | 'reject'
            | 'undo'
            | 'fix'
            | 'dismiss'
            | 'reopen'
            | 'cancel-intent',
        reason?: string,
    ) {
        if (!finding) return
        busy = true
        asking = null
        await perform(finding, action, {
            reason,
            after: () => found.reload(),
        })
        busy = false
    }

    async function merge() {
        if (!finding) return
        busy = true
        await approve(
            {
                ...finding,
                files: latestDiff?.files.length ?? 0,
                checks: checksLine(latestProofs),
            },
            { after: () => found.reload() },
        )
        busy = false
    }

    function onkeydown(event: KeyboardEvent) {
        if (confirmation.open) return
        if ((event.target as HTMLElement).closest('input, textarea, select'))
            return
        if (event.metaKey || event.ctrlKey || event.altKey) return
        if (event.key === 'Escape') go('#/')
        else if (
            event.key === 'a'
            && (finding?.state === 'proposed' || building)
            && !finding?.intent
            && !busy
        )
            void (building ? run('approve') : merge())
    }

    const history = $derived(
        groupEvents(
            (finding?.events ?? []).toReversed(),
            false,
            finding ? (WATCHER_NAMES[finding.watcher] ?? null) : null,
        ),
    )
</script>

<svelte:window {onkeydown} />

<a class="back" href="#/">Inbox</a>

{#if finding}
    <div class="cols" style:--bar="{barHeight}px">
        <div class="body">
            <div class="head">
                <p class="mono app">
                    <a href="#/apps/{finding.appId}">{finding.appId}</a>
                    <Tag {tone}>
                        {STATE_NAMES[finding.state] ?? finding.state}
                    </Tag>
                </p>
                <h1>{finding.title}</h1>
                <p class="faint meta">
                    {WATCHER_NAMES[finding.watcher] ?? finding.watcher}, {finding.severity},
                    first seen {ago(finding.firstSeen)}
                </p>
            </div>

            <section class="blk">
                <h3>What was found</h3>
                {#if finding.detail}<p>{finding.detail}</p>{/if}
                <Evidence {finding} />
                {#if finding.dismissReason}
                    <p class="reason muted">
                        Dismissed: {finding.dismissReason}
                    </p>
                {/if}
                {#if finding.dismissUntil}
                    <p class="reason muted">
                        Comes back {whenOf(finding.dismissUntil)}
                    </p>
                {/if}
            </section>

            <section class="blk">
                <h3>Fix</h3>
                {#if finding.recipe}
                    <p class="label">What the fix runs</p>
                    <ul class="cmds mono">
                        {#each finding.recipe.commands as command (command.join(' '))}
                            <li>{command.join(' ')}</li>
                        {/each}
                    </ul>
                {:else if idea}
                    <p>
                        {finding.state === 'open' ?
                            'An agent builds this on a branch once you approve it. You review the branch before anything merges.'
                        :   'Built by an agent on a branch, never merged without you.'}
                    </p>
                {:else if agent}
                    <p>Fixed by an agent on a branch.</p>
                {:else}
                    <p class="muted">
                        No fix to propose: only you can settle this.
                    </p>
                {/if}
                {#if finding.branch || finding.prUrl}
                    <p class="links">
                        {#if finding.branch}<span>
                                <span class="label">Branch</span>
                                <span class="mono">{finding.branch}</span>
                            </span>{/if}
                        {#if finding.prUrl?.startsWith('https://')}
                            <a
                                href={finding.prUrl}
                                target="_blank"
                                rel="noreferrer"
                            >
                                Pull request
                            </a>
                        {:else if finding.prUrl}
                            <span>Pull request</span>
                        {/if}
                    </p>
                {/if}
                {#if cost !== null}
                    <p class="faint">Agent spend: {usd(cost)}</p>
                {/if}
            </section>

            {#if latestDiff}
                <section class="blk" id="change">
                    <h3>The change</h3>
                    <DiffView id={finding.id} />
                </section>
            {/if}

            {#each attempts as attempt (attempt.id)}
                <section class="blk">
                    <h3>
                        Attempt {attempt.n}, {attempt.how === 'agent' ?
                            'agent'
                        :   'recipe'}{attempt.outcome ?
                            `, ${attempt.outcome.replaceAll('_', ' ')}`
                        :   ', running'}
                    </h3>
                    {#if attempt.proofs.length}
                        <Checks proofs={attempt.proofs} {calm} />
                    {:else}
                        <p class="muted">No checks were recorded.</p>
                    {/if}
                    {#if attempt.error}<p class="mono" class:err={!calm}>
                            {attempt.error}
                        </p>{/if}
                </section>
            {/each}

            <section class="blk">
                <h3>History</h3>
                <ul class="hist">
                    {#each history as event (event.key)}
                        <li>
                            <span class="when num faint">
                                {whenOf(event.ts)}
                            </span>
                            <span>{event.text}</span>
                        </li>
                    {/each}
                </ul>
            </section>
        </div>

        <aside>
            <div class="sticky" bind:offsetHeight={barHeight}>
                <div class="actions">
                    {#if finding.intent}
                        <p class="pending">
                            {pendingLine(
                                finding.intent,
                                idea,
                                store.inbox?.daemon,
                            )}
                        </p>
                        <Button onclick={() => run('cancel-intent')}>
                            Cancel
                        </Button>
                    {:else if asking}
                        <ReasonField
                            label={asking === 'reject' ?
                                'Why reject? (optional)'
                            : asking === 'undo' ? 'Why undo? (optional)'
                            : 'Why dismiss? (optional)'}
                            confirm={asking === 'reject' ? 'Reject'
                            : asking === 'undo' ? 'Undo merge'
                            : 'Dismiss'}
                            {busy}
                            onsubmit={(reason) =>
                                run(
                                    asking as 'reject' | 'undo' | 'dismiss',
                                    reason,
                                )}
                            oncancel={() => (asking = null)}
                        />
                    {:else if building}
                        <Button onclick={() => (asking = 'reject')}>
                            Reject
                        </Button>
                        <Button onclick={() => (asking = 'dismiss')}>
                            Dismiss
                        </Button>
                        <Button variant="main" onclick={() => run('approve')}>
                            Approve and build <kbd>A</kbd>
                        </Button>
                    {:else if finding.state === 'proposed'}
                        <Button onclick={() => (asking = 'reject')}>
                            Reject
                        </Button>
                        <Button variant="main" onclick={merge}>
                            Approve and merge <kbd>A</kbd>
                        </Button>
                    {:else if finding.state === 'merged'}
                        <Button onclick={() => (asking = 'undo')}>
                            Undo merge
                        </Button>
                    {:else if finding.state === 'open' || finding.state === 'needs_you'}
                        <Button onclick={() => (asking = 'dismiss')}>
                            Dismiss
                        </Button>
                        {#if finding.state === 'needs_you'}
                            <Button onclick={() => run('reopen')}>
                                Reopen
                            </Button>
                        {/if}
                        {#if finding.fix === 'deterministic' || finding.fix === 'agent'}
                            <Button variant="main" onclick={() => run('fix')}>
                                Fix now
                            </Button>
                        {/if}
                    {:else if finding.state === 'dismissed'}
                        <Button variant="main" onclick={() => run('reopen')}>
                            Reopen
                        </Button>
                    {:else if closeDismiss}
                        <Button onclick={() => (asking = 'dismiss')}>
                            Dismiss
                        </Button>
                    {:else}
                        <p class="faint">Nothing to do here.</p>
                    {/if}
                </div>
            </div>
        </aside>
    </div>
    <Footer />
{:else if found.error}
    <p class="gone" role="alert">{found.error}</p>
    <p><a class="muted" href="#/">Back to the inbox</a></p>
{/if}

<style>
    .back {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        color: var(--ink2);
    }
    .head {
        padding: 8px 0 0;
    }
    .app {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: 8px;
        color: var(--ink2);
    }
    .meta {
        margin-top: 8px;
    }
    .blk {
        padding: 20px 0;
        border-bottom: 1px solid var(--rule);
    }
    .blk:first-of-type {
        margin-top: 20px;
        border-top: 1px solid var(--ink);
    }
    h3 {
        font-size: 0.8125rem;
        font-weight: 600;
        color: var(--ink2);
        margin-bottom: 6px;
    }
    .blk p {
        max-width: 62ch;
    }
    .reason {
        margin-top: 8px;
    }
    .label {
        color: var(--ink2);
        font-size: 0.8125rem;
        margin-right: 6px;
    }
    .cmds,
    .hist {
        list-style: none;
        padding: 0;
    }
    .cmds li {
        padding: 2px 0;
        overflow-wrap: anywhere;
    }
    .links {
        display: flex;
        gap: 16px;
        margin-top: 10px;
        flex-wrap: wrap;
    }
    .links a {
        text-decoration: underline;
        text-underline-offset: 3px;
        min-height: 24px;
    }
    .err {
        color: var(--bad);
        margin-top: 8px;
        overflow-wrap: anywhere;
    }
    .hist li {
        display: flex;
        gap: 14px;
        padding: 4px 0;
    }
    .when {
        flex: none;
        min-width: 7.5rem;
    }
    .actions {
        display: grid;
        gap: 10px;
        padding: 20px 0;
    }
    .pending {
        color: var(--wait);
        font-weight: 600;
    }
    kbd {
        font-family: var(--mono);
        font-size: 0.75rem;
        border: 1px solid currentcolor;
        border-radius: 3px;
        padding: 0 5px;
        margin-left: 8px;
        opacity: 0.8;
        display: none;
    }
    .gone {
        padding: 28px 0 8px;
    }
    aside {
        display: contents;
    }
    .sticky {
        position: sticky;
        bottom: 0;
        background: var(--ground);
        border-top: 1px solid var(--rule);
        margin: 0 calc(-1 * var(--gutter));
        padding: 12px var(--gutter) calc(12px + env(safe-area-inset-bottom));
        z-index: 5;
    }
    .sticky .actions {
        padding: 0;
        display: flex;
        gap: 8px;
    }
    .sticky .actions :global(button) {
        flex: 1;
    }
    .sticky .actions :global(.main) {
        flex: 2;
    }
    .body {
        padding-bottom: var(--bar, 80px);
    }
    @media (min-width: 900px) {
        .cols {
            display: grid;
            grid-template-columns: minmax(0, 1fr) 280px;
            gap: 56px;
            align-items: start;
        }
        aside {
            display: block;
            position: sticky;
            top: 24px;
        }
        .sticky {
            position: static;
            border: 0;
            margin: 0;
            padding: 0;
            background: none;
        }
        .sticky .actions {
            padding: 16px 0 0;
            display: grid;
        }
        .sticky .actions :global(.main) {
            order: -1;
        }
        .body {
            padding-bottom: 0;
        }
        kbd {
            display: inline;
        }
    }
</style>
