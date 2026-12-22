import { expect, test } from 'bun:test'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import type { Detector } from '../src/core/detector.ts'
import { addApp } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { computeDue, type RunRow } from '../src/daemon/due.ts'
import { cli, makeHome, makeRepo } from './kit.ts'

const absent: Detector = {
    id: 'security/vuln',
    title: 'Vulnerabilities',
    watcher: 'security',
    applies: () => true,
    run: async () => {
        throw new Error('Executable not found in $PATH: "osv-scanner"')
    },
}
const broken: Detector = {
    id: 'hygiene/broken',
    title: 'Broken',
    watcher: 'hygiene',
    applies: () => true,
    run: async () => {
        throw new Error('boom')
    },
}

test('a missing tool is a skipped check, not a failed run, and does not slow the schedule', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const real = realCtx()
    const { app } = await addApp(db, real, repo.path)
    const [skipped, failed] = await scan(db, real, [app], {
        detectors: [absent, broken],
    })
    expect(skipped?.ok).toBe(true)
    expect(skipped?.skipped).toBe('osv-scanner is not installed')
    expect(failed?.ok).toBe(false)
    expect(db.query('SELECT ok FROM runs ORDER BY id').all()).toEqual([
        { ok: 1 },
        { ok: 0 },
    ])

    const runs: RunRow[] = []
    for (let i = 0; i < 4; i++)
        runs.push({
            id: i + 1,
            appId: 'a',
            watcher: 'security',
            detector: 'security/vuln',
            startedAt: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
            ok: true,
        } as RunRow)
    const [row] = computeDue({
        apps: [
            {
                id: 'a',
                tier: 'prod',
                paused: false,
                configError: null,
                watchers: ['security'],
                settings: {
                    watcherOn: { security: true },
                    intervalMs: { security: 3_600_000 },
                },
            },
        ] as never,
        runs,
        now: new Date(Date.UTC(2026, 0, 1, 12)),
    })
    expect(row?.failures).toBe(0)
    repo.cleanup()
})

test('scan exits 0 and says once per cause what was skipped; it exits 1 only when nothing could scan', () => {
    const home = makeHome()
    const bin = join(home.path, 'bin')
    mkdirSync(bin)
    for (const tool of ['bun', 'git'])
        symlinkSync(Bun.which(tool) as string, join(bin, tool))
    home.env.PATH = bin
    const repos = ['one', 'two'].map((name) =>
        makeRepo({
            name,
            files: {
                'package.json': '{"dependencies":{"left-pad":"1.3.0"}}',
                'bun.lock': '{}',
                'README.md': '#',
            },
        }),
    )
    try {
        for (const repo of repos)
            expect(cli(home, ['add', repo.path]).code).toBe(0)
        const out = cli(home, ['scan', '--watcher', 'security'])
        expect(out.code).toBe(0)
        const lines = out.stdout.trimEnd().split('\n')
        expect(
            lines.filter((l) => l.includes('osv-scanner is not installed')),
        ).toHaveLength(1)
        expect(out.stdout).toContain('security checks skipped on 2 apps')
        expect(lines.at(-1)).toMatch(/findings? from \d+ checks? on 2 apps/)
        expect(out.stderr).toBe('')
    } finally {
        for (const repo of repos) repo.cleanup()
        home.cleanup()
    }
})
