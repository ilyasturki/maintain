import { expect, test } from 'bun:test'
import type { SeedFinding } from './seed.ts'
import { cli, makeHome, seed } from './kit.ts'

const clone = (app: string): SeedFinding => ({
    app,
    detector: 'security/vuln',
    kind: 'vuln',
    subject: 'bun.lock',
    severity: 'critical',
    title: '2 packages have a critical vulnerability',
    evidence: { scopes: { 'used in production': 2 } },
    watcher: 'security',
})

function fleet() {
    const home = makeHome()
    seed(home, {
        apps: [
            { id: 'shop', tier: 'prod' },
            { id: 'blog', tier: 'side' },
            { id: 'tpl1', tier: 'side' },
            { id: 'tpl2', tier: 'side' },
            { id: 'tpl3', tier: 'side' },
            { id: 'zeta', tier: 'prod' },
        ],
        findings: [
            clone('tpl1'),
            clone('tpl2'),
            clone('tpl3'),
            ...['tpl1', 'tpl2', 'tpl3'].flatMap((app) => [
                {
                    app,
                    detector: 'hygiene/no-remote',
                    kind: 'no-remote',
                    subject: 'remote',
                    severity: 'medium' as const,
                    title: 'No remote is set',
                },
                {
                    app,
                    detector: 'ci/not-running',
                    kind: 'not-running',
                    subject: 'ci',
                    severity: 'medium' as const,
                    title: 'Workflows exist but the repo has no remote',
                    evidence: { reason: 'no-remote' },
                    watcher: 'ci' as const,
                },
            ]),
            {
                app: 'shop',
                detector: 'security/vuln',
                kind: 'vuln',
                subject: 'bun.lock',
                severity: 'critical',
                title: '1 package, only used in development, is critical',
                evidence: { scopes: { 'development only': 1 } },
                watcher: 'security',
            },
            {
                app: 'shop',
                detector: 'ci/red',
                kind: 'red',
                subject: 'ci',
                severity: 'critical',
                title: 'CI is red on main',
                watcher: 'ci',
                fix: 'none',
            },
            {
                app: 'zeta',
                detector: 'deps/outdated',
                kind: 'outdated',
                subject: 'package.json:patch',
                severity: 'critical',
                title: 'Patch updates in package.json',
                watcher: 'deps',
                fix: 'deterministic',
                recipe: { commands: [['true']], allowedPaths: ['x'] },
            },
            {
                app: 'blog',
                detector: 'hygiene/no-readme',
                kind: 'no-readme',
                subject: 'readme',
                severity: 'low',
                title: 'No README',
            },
        ],
    })
    return home
}

test('today prints at most five ranked lines, one per root cause, then one line of counts', () => {
    const home = fleet()
    try {
        const out = cli(home, ['today'])
        expect(out.code).toBe(0)
        const lines = out.stdout.trimEnd().split('\n')
        expect(lines.length).toBeLessThanOrEqual(6)
        expect(lines[0]).toContain('zeta')
        expect(lines[0]).toContain('fix ready')
        expect(lines[1]).toContain('shop')
        expect(lines[1]).toContain('CI is red')
        expect(lines[2]).toContain('development')
        expect(lines[3]).toContain('×3 apps')
        expect(lines[3]).toContain('critical')
        expect(out.stdout.match(/no remote/gi)?.length).toBe(1)
        expect(out.stdout).not.toContain('Workflows exist')
        expect(lines.at(-1)).toMatch(/^\d+ open findings on \d+ apps/)
        expect(cli(home, []).stdout).toBe(out.stdout)
        const json = JSON.parse(cli(home, ['today', '--json']).stdout)
        expect(json.today).toHaveLength(5)
    } finally {
        home.cleanup()
    }
})

test('findings sorts by that rank and filters by severity, app and top', () => {
    const home = fleet()
    try {
        const all = JSON.parse(cli(home, ['findings', '--json']).stdout)
            .findings as { appId: string; severity: string }[]
        expect(all.slice(0, 3).map((f) => f.appId)).toEqual([
            'zeta',
            'shop',
            'shop',
        ])
        const low = JSON.parse(
            cli(home, ['findings', '--severity', 'low', '--json']).stdout,
        ).findings
        expect(low).toHaveLength(1)
        const top = JSON.parse(
            cli(home, ['findings', '--top', '2', '--json']).stdout,
        ).findings
        expect(top).toHaveLength(2)
        const shop = JSON.parse(
            cli(home, ['findings', '--app', 'shop', '--json']).stdout,
        ).findings
        expect(shop.every((f: { appId: string }) => f.appId === 'shop')).toBe(
            true,
        )
        expect(cli(home, ['findings', '--severity', 'huge']).code).toBe(2)
        expect(cli(home, ['findings', '--app', 'nosuch']).code).toBe(1)
    } finally {
        home.cleanup()
    }
})

test('status rejects an unknown app and shows one app when named', () => {
    const home = fleet()
    try {
        expect(cli(home, ['status', 'nosuch']).code).toBe(1)
        const one = cli(home, ['status', 'shop'])
        expect(one.code).toBe(0)
        expect(one.stdout).toContain('shop')
        expect(one.stdout).not.toContain('blog')
    } finally {
        home.cleanup()
    }
})

test('maintain alone prints the help on a home with no app', () => {
    const home = makeHome()
    try {
        expect(cli(home, []).stdout).toContain('Usage: maintain')
    } finally {
        home.cleanup()
    }
})

test('today and findings never cut a long title at 80 columns', () => {
    const home = makeHome()
    const title =
        '26 vulnerable packages, 21 of them used in production, need an update before the next release'
    seed(home, {
        apps: [{ id: 'shop', tier: 'prod' }],
        findings: [
            {
                app: 'shop',
                detector: 'security/vuln',
                kind: 'vuln',
                subject: 'bun.lock',
                severity: 'critical',
                title,
                watcher: 'security',
                fix: 'none',
            },
        ],
    })
    home.env.COLUMNS = '80'
    try {
        for (const args of [['today'], ['findings']]) {
            const out = cli(home, args)
            expect(out.stdout).not.toContain('…')
            expect(out.stdout.replace(/\s+/g, ' ')).toContain(title)
            for (const line of out.stdout.split('\n'))
                expect(line.length).toBeLessThanOrEqual(80)
        }
        const today = cli(home, ['today']).stdout
        expect(today.split('\n')[0]).toMatch(/^critical\s+shop\s/)
        expect(today.split('\n').at(-3)).toMatch(/— needs you$/)
    } finally {
        home.cleanup()
    }
})
