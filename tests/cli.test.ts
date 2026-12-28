import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { openDb } from '../src/core/db.ts'
import { dropSending, keepSending } from '../src/core/sending.ts'
import { acquireLock, daemonLockPath } from '../src/daemon/lock.ts'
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
                skipped: null,
            },
        ])

        const status = JSON.parse(cli(home, ['status', '--json']).stdout)
        expect(status.apps[0].openFindings).toMatchObject({ low: 1, high: 0 })
        expect(cli(home, ['status']).stdout).toMatch(
            /work\s+not chosen\s+side\s+0\s+0\s+0\s+1\s+0\s+just now/,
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
            'copy_made',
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

test('dismiss --for expires, and review and reviews work from the command line', () => {
    const repo = makeRepo({
        files: { 'package.json': '{}', 'README.md': '# app\n' },
        remote: true,
    })
    try {
        withHome((home) => {
            cli(home, ['add', repo.path])
            cli(home, ['scan', '--watcher', 'hygiene'])
            const id: string = JSON.parse(
                cli(home, ['findings', '--json']).stdout,
            ).findings[0].id
            const lapse = cli(home, ['dismiss', id, '--for', '90d', '--json'])
            expect(lapse.code).toBe(0)
            expect(
                JSON.parse(cli(home, ['show', id, '--json']).stdout).finding
                    .dismissUntil,
            ).toMatch(/^\d{4}-\d\d-\d\dT/)
            expect(cli(home, ['dismiss', id, '--for', 'tomorrow']).code).toBe(2)

            expect(cli(home, ['reviews']).stdout).toContain('no reviews yet')
            const dry = cli(home, [
                'review',
                'work',
                '--kind',
                'health',
                '--dry-run',
            ])
            expect(dry.code).toBe(0)
            expect(dry.stdout).toContain('# Dossier')
            expect(dry.stdout).toContain('# Prompt: health')
            expect(dry.stdout).toContain('untrusted data')
            expect(
                JSON.parse(cli(home, ['reviews', '--json']).stdout).reviews,
            ).toEqual([])
            expect(
                cli(home, ['review', 'work', '--kind', 'nonsense']).code,
            ).toBe(2)
            expect(cli(home, ['review']).code).toBe(2)
            const due = cli(home, ['due']).stdout
            expect(due).toContain('review')
            expect(cli(home, ['watchers']).stdout).toContain('review/ideas')
        })
    } finally {
        repo.cleanup()
    }
})

test('exit codes: 0 fine, 1 error, 2 usage', () => {
    withHome((home) => {
        expect(cli(home, ['--version']).stdout.trim()).toMatch(
            /^\d+\.\d+\.\d+$/,
        )
        expect(cli(home, ['--help']).code).toBe(0)
        expect(cli(home, []).code).toBe(0)
        expect(cli(home, ['frobnicate']).code).toBe(2)
        expect(cli(home, ['scan', '--watcher', 'nonsense']).code).toBe(2)
        expect(cli(home, ['findings', '--bogus']).code).toBe(2)
        expect(cli(home, ['add']).code).toBe(2)
        expect(cli(home, ['log', '--limit', 'abc']).code).toBe(2)
        expect(cli(home, ['findings', '--state', '--json']).code).toBe(1)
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
            'policy.mode must be one of propose, auto',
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

test('due, tier, watchers, digest --print and doctor work through the CLI', () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    withHome((home) => {
        expect(cli(home, ['add', repo.path]).code).toBe(0)
        const due = JSON.parse(cli(home, ['due', '--json']).stdout).due
        expect(
            due.some(
                (r: { watcher: string; reason: string }) =>
                    r.watcher === 'hygiene' && r.reason === 'never run',
            ),
        ).toBe(true)
        expect(cli(home, ['due']).stdout).toContain('NEXT RUN')

        expect(cli(home, ['tier', 'work', 'prod']).stdout).toContain(
            'work is now prod',
        )
        expect(cli(home, ['tier', 'work', 'huge']).code).toBe(2)

        const watchers = cli(home, ['watchers']).stdout
        expect(watchers).toContain('hygiene/no-readme')

        expect(cli(home, ['digest', '--print']).stdout).toContain(
            'nothing to report',
        )
        expect(cli(home, ['digest']).stderr).toContain('no channel configured')

        const doctor = cli(home, ['doctor', '--json'])
        const health = JSON.parse(doctor.stdout)
        expect(health.checks.map((c: { id: string }) => c.id)).toEqual(
            expect.arrayContaining(['git', 'database', 'tick', 'disk']),
        )
        expect(doctor.code).toBe(health.ok ? 0 : 1)
    })
    repo.cleanup()
})

test('run ticks once, scans what is due, and says nothing when there is nothing to do', () => {
    const repo = makeRepo()
    withHome((home) => {
        mkdirSync(`${home.env.XDG_CONFIG_HOME}/maintain`, { recursive: true })
        writeFileSync(
            `${home.env.XDG_CONFIG_HOME}/maintain/config.toml`,
            '[watchers]\nreview = false\n',
        )
        expect(cli(home, ['add', repo.path]).code).toBe(0)
        const first = cli(home, ['run'])
        expect(first.code).toBe(0)
        expect(first.stdout).toContain('scan')
        expect(cli(home, ['run']).stdout).toContain('nothing to do')
        const findings = JSON.parse(cli(home, ['findings', '--json']).stdout)
            .findings as { detector: string }[]
        expect(
            findings.filter((f) => f.detector === 'hygiene/no-readme'),
        ).toHaveLength(1)
    })
    repo.cleanup()
})

test('install --systemd writes the unit to --dir, prints the two commands and enables nothing', () => {
    withHome((home) => {
        const dir = `${home.path}/units`
        const result = cli(home, ['install', '--systemd', '--dir', dir])
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('systemctl --user daemon-reload')
        expect(result.stdout).toContain(
            'systemctl --user enable --now maintain.service',
        )
        const unit = readFileSync(`${dir}/maintain.service`, 'utf8')
        expect(unit).toContain('NoNewPrivileges=yes')
        expect(unit).toMatch(/ExecStart=.*cli\.ts start/)
        expect(cli(home, ['install']).code).toBe(2)
    })
})

test('discover prints a table and adds nothing without --yes, then adds with --yes', () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    withHome((home) => {
        const parent = dirname(repo.path)
        const dry = cli(home, ['discover', parent, '--depth', '1'])
        expect(dry.code).toBe(0)
        expect(dry.stdout).toContain('work')
        expect(dry.stdout).toContain('nothing added')
        expect(
            JSON.parse(cli(home, ['apps', '--json']).stdout).apps,
        ).toHaveLength(0)
        expect(
            cli(home, ['discover', parent, '--depth', '1', '--yes']).stdout,
        ).toContain('added 1: work')
        expect(
            JSON.parse(cli(home, ['apps', '--json']).stdout).apps,
        ).toHaveLength(1)
    })
    repo.cleanup()
})

test('fix, attempts, approve, undo and reject run the pipeline from the command line', () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const home = makeHome()
    try {
        mkdirSync(`${home.env.XDG_CONFIG_HOME}/maintain`, { recursive: true })
        writeFileSync(
            `${home.env.XDG_CONFIG_HOME}/maintain/config.toml`,
            '[fix]\nallowUnsandboxed = true\n',
        )
        seed(home, {
            apps: [{ id: 'work', path: repo.path }],
            findings: [
                {
                    app: 'work',
                    detector: 'hygiene/no-readme',
                    kind: 'no-readme',
                    subject: 'README',
                    watcher: 'hygiene',
                    severity: 'low',
                    fix: 'deterministic',
                    recipe: {
                        commands: [
                            ['sh', '-c', 'printf "# app\\n" > README.md'],
                        ],
                        allowedPaths: ['README.md'],
                    },
                },
            ],
        })
        const listed = JSON.parse(cli(home, ['findings', '--json']).stdout)
            .findings as { id: string }[]
        const short = (listed[0] as { id: string }).id.slice(0, 8)
        const before = repo.git('status', '--porcelain')

        expect(cli(home, ['fix', short, '--dry-run']).stdout).toContain(
            'no mode chosen yet',
        )
        expect(cli(home, ['mode', 'work', 'auto']).stdout).toContain(
            '1 app set to auto',
        )
        const plan = cli(home, ['fix', short, '--dry-run'])
        expect(plan.code).toBe(0)
        expect(plan.stdout).toContain('would run')
        expect(plan.stdout).toContain('proposed only')
        expect(repo.git('status', '--porcelain')).toBe(before)
        const queue = cli(home, ['fix', '--pending', '--dry-run'])
        expect(queue.code).toBe(0)
        expect(queue.stdout).toContain('nothing to do')
        expect(repo.git('status', '--porcelain')).toBe(before)
        expect(repo.git('branch', '--list', 'maintain/*')).toBe('')
        expect(cli(home, ['attempts', short]).stdout).toContain('no attempts')

        const fixed = cli(home, ['fix', short, '--json'])
        expect(fixed.code).toBe(0)
        const attempts = cli(home, ['attempts', short]).stdout
        expect(attempts).toContain('#1 recipe proposed')
        expect(attempts).toContain('pass gate:detector-clean')
        expect(repo.git('branch', '--list', 'maintain/*')).toContain(
            'maintain/no-readme-',
        )

        const db = openDb(`${home.env.MAINTAIN_HOME}/maintain.db`)
        const id = (listed[0] as { id: string }).id
        keepSending(db, id, {
            sha: 'a'.repeat(40),
            prUrl: null,
            alone: false,
            watch: false,
        })
        const late = cli(home, ['reject', short])
        expect(late.code).toBe(1)
        expect(late.stderr).toContain('too late to stop it')
        dropSending(db, id)
        db.close()

        expect(cli(home, ['reject', short, '--reason', 'not now']).code).toBe(0)
        const shown = cli(home, ['show', short]).stdout
        expect(shown).toContain('rejected')
        expect(shown).toContain('reason: not now')
        expect(shown).toContain('no retry without a fix intent')
        expect(repo.git('branch', '--list', 'maintain/*')).toBe('')
        expect(cli(home, ['fix', '--pending']).stdout).toContain(
            'nothing to do',
        )

        expect(cli(home, ['fix', short]).code).toBe(0)
        const approved = cli(home, ['approve', short])
        expect(approved.code).toBe(0)
        expect(repo.git('show', 'maintain/saved:README.md')).toBe('# app')
        expect(repo.git('ls-files', 'README.md')).toBe('')
        const undone = cli(home, ['undo', short, '--reason', 'oops'])
        expect(undone.code).toBe(0)
        expect(
            repo.git('ls-tree', '--name-only', 'maintain/saved'),
        ).not.toContain('README.md')
        expect(cli(home, ['approve', short]).code).toBe(1)
    } finally {
        home.cleanup()
        repo.cleanup()
    }
})

test('a word nobody expects after start is refused, not ignored', () => {
    withHome((home) => {
        for (const command of ['start', 'serve', 'daemon']) {
            // The port is wrong too, so that nothing starts whatever is answered.
            const port = ['--port', 'none']
            const forgotten = cli(home, [command, 'dry-run', ...port])
            expect(forgotten.code).toBe(2)
            expect(forgotten.stderr).toContain('dry-run is written --dry-run')
            const unknown = cli(home, [command, 'shop', ...port])
            expect(unknown.code).toBe(2)
            expect(unknown.stderr).toContain(`${command} takes no "shop"`)
        }
        expect(cli(home, ['run', 'dry-run']).code).toBe(2)
    })
})

test('dry-run without its dashes is refused after any command', () => {
    withHome((home) => {
        seed(home, { apps: [{ id: 'x' }] })
        const forgotten = cli(home, ['pause', 'x', 'dry-run'])
        expect(forgotten.code).toBe(2)
        expect(forgotten.stderr).toContain('dry-run is written --dry-run')
        expect(cli(home, ['log', 'x']).stdout).not.toContain('paused')
    })
})

test('dismiss --reason is stored and shown, and cleared on reopen', () => {
    withHome((home) => {
        seed(home, { apps: [{ id: 'x' }], findings: [{ app: 'x' }] })
        const id = JSON.parse(cli(home, ['findings', '--json']).stdout)
            .findings[0].id
        expect(cli(home, ['dismiss', id, '--reason', 'a fixture']).code).toBe(0)
        expect(cli(home, ['show', id]).stdout).toMatch(/^reason\s+a fixture/m)
        expect(cli(home, ['reopen', id]).code).toBe(0)
        expect(cli(home, ['show', id]).stdout).not.toMatch(/^reason\s/m)
    })
})

test('mode sets one app, all apps or a tier, and apps and status show it', () => {
    const repo = makeRepo()
    withHome((home) => {
        cli(home, ['add', repo.path])
        const shown = (): { mode: string | null; tier: string } =>
            JSON.parse(cli(home, ['apps', '--json']).stdout).apps[0]
        expect(shown().mode).toBeNull()
        expect(cli(home, ['apps']).stdout).toContain('not chosen')
        expect(cli(home, ['mode', 'work']).code).toBe(2)
        expect(cli(home, ['mode', 'work', 'yolo']).code).toBe(2)
        expect(cli(home, ['mode', '--tier', 'prod', 'auto']).stdout).toContain(
            'no app matches',
        )
        expect(shown().mode).toBeNull()
        expect(cli(home, ['mode', '--tier', 'side', 'propose']).code).toBe(0)
        expect(shown().mode).toBe('propose')
        expect(cli(home, ['mode', '--all', 'report']).code).toBe(2)
        expect(cli(home, ['mode', '--all', 'auto']).code).toBe(0)
        expect(cli(home, ['status']).stdout).toMatch(/work\s+auto\s+side/)
        expect(
            JSON.parse(cli(home, ['log', 'work', '--json']).stdout)
                .events.map((e: { action: string }) => e.action)
                .filter((a: string) => a === 'mode_changed'),
        ).toHaveLength(2)
    })
    repo.cleanup()
})

test('a second daemon exits at once and names the process that holds the lock', () => {
    const home = makeHome()
    try {
        cli(home, ['status'])
        const held = acquireLock(
            daemonLockPath(home.env.MAINTAIN_HOME as string),
            new Date(),
        )!
        const result = cli(home, ['daemon', '--interval', '1'])
        expect(result.code).toBe(1)
        expect(result.stderr).toContain(
            `another daemon is already running (process ${process.pid}`,
        )
        held.release()
    } finally {
        home.cleanup()
    }
})

test('tables fit 80 columns by wrapping the title, and show wraps', () => {
    const home = makeHome()
    try {
        const long = `Update ${'very-long-package-name-'.repeat(8)}to the latest release`
        seed(home, {
            apps: [{ id: 'wide' }],
            findings: [
                { app: 'wide', title: long, detail: `${'word '.repeat(60)}` },
            ],
        })
        const listed = cli(home, ['findings']).stdout
        for (const line of listed.split('\n'))
            expect(line.length).toBeLessThanOrEqual(80)
        expect(listed.replace(/\s+/g, '')).toContain(long.replace(/\s+/g, ''))
        const id = JSON.parse(cli(home, ['findings', '--json']).stdout)
            .findings[0].id as string
        const shown = cli(home, ['show', id.slice(0, 8)]).stdout
        for (const line of shown.split('\n'))
            expect(line.length).toBeLessThanOrEqual(80)
        expect(shown).toContain('very-long-package-name')
    } finally {
        home.cleanup()
    }
})

test('scan prints a line per app, a line per cause, and everything with --verbose', () => {
    const home = makeHome()
    const repo = makeRepo({
        name: 'TEST-scan',
        files: { 'package.json': '{}' },
    })
    try {
        cli(home, ['add', repo.path])
        const plain = cli(home, ['scan'])
        expect(plain.stdout).toMatch(
            /^test-scan: \d+ findings? from \d+ checks?$/m,
        )
        expect(plain.stdout).not.toContain('hygiene/')
        const verbose = cli(home, ['scan', '--verbose'])
        expect(verbose.stdout).toContain('hygiene/')
    } finally {
        repo.cleanup()
        home.cleanup()
    }
})

test('help: per command with the valid values, bare maintain, version, and --json errors', () => {
    const home = makeHome()
    try {
        expect(cli(home, ['mode', '--help']).stdout).toContain(
            'Modes: propose, auto',
        )
        expect(cli(home, ['help', 'scan']).stdout).toContain(
            'one of: security, deps, ci, hygiene, review',
        )
        expect(cli(home, ['help', 'nope']).code).toBe(2)
        expect(cli(home, []).stdout).toContain('Usage: maintain')
        expect(cli(home, ['version']).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)
        const failed = cli(home, ['show', 'abcdef', '--json'])
        expect(failed.code).toBe(1)
        expect(JSON.parse(failed.stdout)).toEqual({
            error: expect.stringContaining('abcdef'),
        })
        expect(failed.stderr).toBe('')
    } finally {
        home.cleanup()
    }
})

test('doctor marks missing optional tools as optional, not FAIL', () => {
    const home = makeHome()
    try {
        const out = cli(home, ['doctor']).stdout
        expect(out).not.toMatch(/^FAIL (gh|osv-scanner|gitleaks|nix|claude)/m)
    } finally {
        home.cleanup()
    }
})

test('an unknown key or table in config.toml is an error naming it', () => {
    const home = makeHome()
    try {
        for (const [text, named] of [
            ['[bogus]\na = 1\n', 'unknown key bogus'],
            ['foo = 1\n', 'unknown key foo'],
            ['[watchers]\nnope = true\n', 'unknown key watchers.nope'],
        ] as const) {
            const file = join(
                home.env.XDG_CONFIG_HOME as string,
                'maintain/config.toml',
            )
            mkdirSync(dirname(file), { recursive: true })
            writeFileSync(file, text)
            const result = cli(home, ['status'])
            expect(result.code).toBe(1)
            expect(result.stderr).toContain(named)
        }
    } finally {
        home.cleanup()
    }
})
