import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { epssKey } from '../src/detectors/security/ranking.ts'
import { cli, makeHome, makeRepo } from './kit.ts'

const fixtures = join(import.meta.dir, 'fixtures/security')

function stub(bin: string, name: string, script: string): void {
    const file = join(bin, name)
    writeFileSync(file, `#!/bin/sh\n${script}\n`)
    chmodSync(file, 0o755)
}

test('scan --watcher security on a temp repo, then show prints advisories and the ranking rule', async () => {
    const repo = makeRepo({
        files: {
            'package.json': '{"dependencies":{"lodash":"4.17.20"}}',
            'package-lock.json': '{}',
            'credentials.json': '{}',
            'src/a.ts': 'export const a = 1\n',
        },
    })
    const home = makeHome()
    const bin = mkdtempSync(join(tmpdir(), 'maintain-bin-'))
    try {
        stub(
            bin,
            'osv-scanner',
            `sed "s#/REPO#$(pwd -P)#" ${join(fixtures, 'osv-package-lock.json')}\nexit 1`,
        )
        stub(bin, 'gitleaks', `cat ${join(fixtures, 'gitleaks-dir.json')}`)
        home.env.PATH = `${bin}:${process.env.PATH}`

        const cache = join(home.env.MAINTAIN_HOME as string, 'cache')
        mkdirSync(cache, { recursive: true })
        writeFileSync(join(cache, 'kev.json'), '{"vulnerabilities":[]}')
        writeFileSync(
            join(
                cache,
                epssKey([
                    'CVE-2020-28500',
                    'CVE-2021-23337',
                    'CVE-2021-44906',
                    'CVE-2025-13465',
                    'CVE-2026-4800',
                ]),
            ),
            await Bun.file(join(fixtures, 'epss.json')).text(),
        )

        expect(cli(home, ['add', repo.path]).code).toBe(0)
        const scan = cli(home, ['scan', '--watcher', 'security', '--json'])
        expect(scan.stderr).toBe('')
        const runs = JSON.parse(scan.stdout).runs
        expect(
            runs.map((r: { detector: string; ok: boolean; found: number }) => [
                r.detector,
                r.ok,
                r.found,
            ]),
        ).toEqual([
            ['security/vuln', true, 1],
            ['security/secret', true, 2],
            ['security/secret-file', true, 1],
            ['security/history-secret', true, 0],
            ['security/workflow-risk', true, 0],
        ])

        const findings = JSON.parse(
            cli(home, ['findings', '--watcher', 'security', '--json']).stdout,
        ).findings as { id: string; kind: string; subject: string }[]
        const lodash = findings.find((f) => f.subject === 'package-lock.json')
        const shown = cli(home, [
            'show',
            (lodash as { id: string }).id.slice(0, 8),
        ])
        expect(shown.stdout).toContain('severity    critical')
        expect(shown.stdout).toContain('cvss: highest CVSS 7.2: high')
        expect(shown.stdout).toContain(
            'epss: EPSS 0.1 or more (CVE-2021-23337): raised one step to critical',
        )
        expect(shown.stdout).toContain('GHSA-r5fr-rjxr-66jc (CVE-2026-4800')
        expect(shown.stdout).toContain('fixed in 4.17.21')
        expect(shown.stdout).toContain('lodash 4.17.20')
        expect(shown.stdout + scan.stdout).not.toContain('ghp_')
    } finally {
        home.cleanup()
        repo.cleanup()
        rmSync(bin, { recursive: true, force: true })
    }
})
