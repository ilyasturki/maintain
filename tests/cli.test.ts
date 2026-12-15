import { expect, test } from 'bun:test'
import { type Home, cli, makeHome, makeRepo, seed } from './kit.ts'

function withHome(run: (home: Home) => void): void {
    const home = makeHome()
    try {
        run(home)
    } finally {
        home.cleanup()
    }
}

test('add, scan, status, findings, show and log work end to end on a temp repo', () => {
    const repo = makeRepo({
        files: { 'package.json': '{}', '.gitignore': 'node_modules/\n' },
        remote: true,
    })
    withHome((home) => {
        expect(cli(home, ['add', repo.path]).stdout).toContain('added work')
        expect(cli(home, ['add', repo.path]).stdout).toContain(
            'already added work',
        )

        const scan = cli(home, ['scan', '--watcher', 'hygiene', '--json'])
        expect(scan.code).toBe(0)
        expect(
            JSON.parse(scan.stdout).runs.filter(
                (run: { found: number }) => run.found > 0,
            ),
        ).toEqual([
            {
                appId: 'work',
                detector: 'hygiene/no-readme',
                watcher: 'hygiene',
                ok: true,
                found: 1,
                error: null,
            },
        ])

        const status = JSON.parse(cli(home, ['status', '--json']).stdout)
        expect(status.apps[0].openFindings).toMatchObject({ low: 1, high: 0 })
        expect(cli(home, ['status']).stdout).toMatch(
            /work\s+0\s+0\s+0\s+1\s+0\s+just now/,
        )

        const findings = JSON.parse(
            cli(home, ['findings', '--json']).stdout,
        ).findings
        expect(findings).toHaveLength(1)
        const id: string = findings[0].id
        const shown = cli(home, ['show', id.slice(0, 6)])
        expect(shown.stdout).toContain('No README at the repository root')

        expect(cli(home, ['dismiss', id.slice(0, 8)]).stdout).toContain(
            'is now dismissed',
        )
        expect(cli(home, ['findings']).stdout).toContain('no findings')
        expect(
            JSON.parse(
                cli(home, ['findings', '--state', 'dismissed', '--json'])
                    .stdout,
            ).findings,
        ).toHaveLength(1)
        expect(cli(home, ['reopen', id]).stdout).toContain('is now open')

        const log = JSON.parse(
            cli(home, ['log', 'work', '--json']).stdout,
        ).events
        expect(log.map((e: { action: string }) => e.action)).toEqual([
            'app_added',
            'detected',
            'dismissed',
            'open',
        ])

        expect(cli(home, ['pause']).stdout).toContain('paused everything')
        expect(JSON.parse(cli(home, ['status', '--json']).stdout).paused).toBe(
            true,
        )
        expect(cli(home, ['resume', 'work']).code).toBe(0)
        expect(cli(home, ['remove', 'work']).stdout).toContain('removed work')
        expect(cli(home, ['apps']).stdout).toContain('no apps')
    })
    repo.cleanup()
})

test('exit codes: 0 fine, 1 error, 2 usage', () => {
    withHome((home) => {
        expect(cli(home, ['--version']).stdout.trim()).toMatch(
            /^\d+\.\d+\.\d+$/,
        )
        expect(cli(home, ['--help']).code).toBe(0)
        expect(cli(home, []).code).toBe(2)
        expect(cli(home, ['frobnicate']).code).toBe(2)
        expect(cli(home, ['scan', '--watcher', 'nonsense']).code).toBe(2)
        expect(cli(home, ['findings', '--bogus']).code).toBe(2)
        expect(cli(home, ['add']).code).toBe(2)
        expect(cli(home, ['log', '--limit', 'abc']).code).toBe(2)
        expect(cli(home, ['findings', '--state', '--json']).code).toBe(2)
        expect(cli(home, ['add', '-x']).code).toBe(2)
        const missing = cli(home, ['show', 'abcdef'])
        expect(missing.code).toBe(1)
        expect(missing.stderr).toContain('no finding matches')
        expect(cli(home, ['add', home.path]).code).toBe(1)
    })
})

test('an invalid .maintain.toml is listed with its error and does not stop the other apps', () => {
    const repo = makeRepo({
        files: { '.maintain.toml': '[policy]\nmode = "yolo"\n' },
    })
    withHome((home) => {
        expect(cli(home, ['add', repo.path]).code).toBe(0)
        const status = cli(home, ['status'])
        expect(status.code).toBe(0)
        expect(status.stdout).toContain('config error')
        expect(status.stdout).toContain(
            'policy.mode must be one of report, propose, auto',
        )
        expect(cli(home, ['apps']).code).toBe(0)
    })
    repo.cleanup()
})

test('seeded findings in any state show up with their attempts through the CLI', () => {
    withHome((home) => {
        seed(home, {
            apps: [{ id: 'x' }],
            findings: [
                {
                    app: 'x',
                    state: 'gave_up',
                    attempts: [{ how: 'agent', outcome: 'agent_failed' }],
                },
            ],
        })
        const id = JSON.parse(cli(home, ['findings', '--json']).stdout)
            .findings[0].id
        expect(cli(home, ['show', id]).stdout).toContain('agent_failed')
    })
})
