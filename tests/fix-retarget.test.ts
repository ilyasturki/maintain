import { afterEach, expect, test } from 'bun:test'
import { git } from './kit.ts'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import type { Detector } from '../src/core/detector.ts'
import { vulnerableNames } from '../src/detectors/security/vuln.ts'
import { attemptFix } from '../src/fix/index.ts'
import { type World, makeWorld, proofNames } from './fixkit.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const bump = (to: string) => ({
    commands: [['sh', '-c', `echo ${to} > VERSION`]],
    allowedPaths: ['VERSION'],
})

function registry(next: Record<string, string | null>): Detector {
    return {
        id: 'security/vuln',
        watcher: 'security',
        title: 'locked packages have no known problems',
        applies: () => true,
        async run(app, ctx) {
            const installed = (
                (await ctx.readFile(join(app.path, 'VERSION'))) ?? ''
            ).trim()
            if (!(installed in next)) return []
            const to = next[installed] as string | null
            return [
                {
                    kind: 'vuln',
                    subject: 'VERSION',
                    severity: 'high',
                    title: `1 vulnerable package: lodash ${installed}`,
                    detail: `lodash ${installed} has known problems.`,
                    evidence: {
                        class: 'minor',
                        members: [`lodash ${installed}`],
                    },
                    fix: to ? 'deterministic' : 'manual',
                    ...(to ? { recipe: bump(to) } : {}),
                },
            ]
        },
    }
}

async function run(next: Record<string, string | null>) {
    world = await makeWorld({
        files: { VERSION: '4.17.15\n' },
        detectors: [registry(next)],
        config: '[verify]\ncommand = "sh test.sh"\n[policy]\nmode = "propose"\n',
    })
    await world.scanAll()
    const id = world.findingId('security/vuln')
    const result = await attemptFix(world.env, id)
    return { w: world, id, result }
}

test('a package whose new version has its own advisory is updated again to the newer fix', async () => {
    const { w, id, result } = await run({
        '4.17.15': '4.18.0',
        '4.18.0': '4.18.1',
    })
    expect(result.status).toBe('proposed')
    const names = proofNames(w.db, id).map((p) => p.name)
    expect(names).toContain('retarget')
    const branch = listAttempts(w.db, id)[0]?.branch
    expect(git(w.kept(), 'show', `${branch}:VERSION`).trim()).toBe('4.18.1')
})

test('a second miss stops with the reason in plain words and leaves the finding open', async () => {
    const { result } = await run({
        '4.17.15': '4.18.0',
        '4.18.0': '4.18.1',
        '4.18.1': null,
    })
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toBe('no clean version of lodash within this major')
})

test('a new version with no newer fix stops the same way', async () => {
    const { result } = await run({ '4.17.15': '4.18.0', '4.18.0': null })
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toBe('no clean version of lodash within this major')
})

test('a clean first update takes the one-step path', async () => {
    const { w, id, result } = await run({ '4.17.15': '4.17.21' })
    expect(result.status).toBe('proposed')
    expect(proofNames(w.db, id).map((p) => p.name)).not.toContain('retarget')
})

test('the names come from the members, once each', () => {
    expect(
        vulnerableNames({
            kind: 'vuln',
            subject: 'bun.lock',
            severity: 'high',
            title: 't',
            detail: 'd',
            evidence: {
                members: ['lodash 4.18.0', 'lodash 3.0.0', '@a/b 1.0.0'],
            },
        } as never),
    ).toBe('lodash, @a/b')
})
