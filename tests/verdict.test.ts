import { afterEach, expect, test } from 'bun:test'
import { listFindings } from '../src/api/queries.ts'
import { summarise } from '../src/cli/init.ts'
import { planFix } from '../src/fix/index.ts'
import { type World, makeWorld, noLicense, staleVersion } from './fixkit.ts'

const worlds: World[] = []
afterEach(() => {
    for (const w of worlds.splice(0)) w.cleanup()
})

async function world(options: Parameters<typeof makeWorld>[0]): Promise<World> {
    const w = await makeWorld(options)
    worlds.push(w)
    await w.scanAll()
    return w
}

async function perKind(w: World): Promise<{
    dryRunAlone: Record<string, number>
    summaryAlone: Record<string, number>
    outcomes: string[]
}> {
    const dryRunAlone: Record<string, number> = {}
    const outcomes: string[] = []
    for (const finding of listFindings(w.db, { app: w.app.id })) {
        if (finding.fix !== 'deterministic' && finding.fix !== 'agent') continue
        const plan = await planFix(w.env, finding.id, true)
        outcomes.push(`${finding.detector}: ${plan.outcome}`)
        if (plan.outcome.startsWith('merged alone'))
            dryRunAlone[finding.detector] =
                (dryRunAlone[finding.detector] ?? 0) + 1
    }
    const summary = await summarise(w.env, [w.app], 'auto')
    return { dryRunAlone, summaryAlone: summary.alone, outcomes }
}

test('the init summary and the dry run agree for a recipe fix with a strong proof', async () => {
    const w = await world({})
    const { dryRunAlone, summaryAlone } = await perKind(w)
    expect(dryRunAlone).toEqual({ 'deps/outdated': 1 })
    expect(summaryAlone).toEqual(dryRunAlone)
})

test('they agree on a recipe fix whose proof is weak: both say it only waits', async () => {
    const w = await world({
        config: '',
        files: { 'package.json': '{"scripts":{"build":"true"}}\n' },
    })
    const { dryRunAlone, summaryAlone, outcomes } = await perKind(w)
    expect(outcomes.join('\n')).toContain('the proof is')
    expect(dryRunAlone).toEqual({})
    expect(summaryAlone).toEqual({})
})

test('they agree that a fix written by an agent waits when agentAutoMerge is off', async () => {
    const w = await world({
        globalConfig: '[policy]\nagentAutoMerge = false\n',
        detectors: [staleVersion(undefined, 'agent'), noLicense],
    })
    const { dryRunAlone, summaryAlone, outcomes } = await perKind(w)
    expect(outcomes.join('\n')).toContain('an agent wrote part of this fix')
    expect(dryRunAlone).toEqual({})
    expect(summaryAlone).toEqual({})
})
