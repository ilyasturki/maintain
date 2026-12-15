import { expect, test } from 'bun:test'
import { cutAtWord, plural, table, wrapCell } from '../src/cli/format.ts'
import { type Home, cli, makeHome, seed } from './kit.ts'

const REASONS = [
    'a deploy file (railway.json) and a recent release workflow',
    'homepage https://shop.example.com',
    'last deploy ran on 2026-01-01',
]

function fleet(): Home {
    const home = makeHome()
    seed(home, {
        apps: [
            {
                id: 'shop-front',
                name: 'Shop-Front',
                tier: 'prod',
                tierReasons: REASONS,
            },
            {
                id: 'blog',
                name: 'Blog',
                tier: 'side',
                tierReasons: [
                    '1 commit in the last 30 days',
                    'no sign of a deployment',
                ],
            },
            { id: 'api', name: 'API', tier: 'prod' },
        ],
        findings: [
            {
                app: 'shop-front',
                title: `Update ${'very-long-package-name '.repeat(6)}to the latest release`,
                severity: 'high',
            },
            { app: 'blog', title: 'No README', severity: 'low' },
        ],
        runs: [
            {
                app: 'blog',
                watcher: 'deps',
                finishedAt: '2026-01-01T00:00:00.000Z',
            },
        ],
    })
    expect(
        cli(home, ['prod', 'add', 'shop-front', 'https://shop.example.com'])
            .code,
    ).toBe(0)
    return home
}

const COMMANDS: string[][] = [
    ['apps'],
    ['status'],
    ['findings'],
    ['due'],
    ['watchers'],
    ['reviews'],
    ['prod', 'list'],
]

for (const width of [80, 120])
    test(`every table fits ${width} columns, in plain words`, () => {
        const home = fleet()
        try {
            home.env.COLUMNS = String(width)
            for (const args of COMMANDS) {
                const out = cli(home, args)
                expect(out.code).toBe(0)
                for (const line of out.stdout.split('\n'))
                    expect(
                        line.length,
                        `${args.join(' ')} at ${width}: ${line}`,
                    ).toBeLessThanOrEqual(width)
            }
            const apps = cli(home, ['apps']).stdout
            expect(apps).toContain('Shop-Front')
            expect(apps).toContain('API')
            expect(apps).not.toContain('shop-front')
            const flat = apps.replace(/\s+/g, ' ')
            for (const reason of REASONS.slice(0, 3))
                for (const word of reason.split(' '))
                    expect(flat).toContain(word)
            expect(flat).toContain('1 commit in')
            expect(flat).not.toContain('1 commits')
            expect(cli(home, ['findings']).stdout).toContain('Shop-Front')
        } finally {
            home.cleanup()
        }
    })

test('a reason is wrapped to a second line, never cut', () => {
    const home = fleet()
    try {
        home.env.COLUMNS = '80'
        const apps = cli(home, ['apps']).stdout
        expect(apps).not.toContain('…')
        expect(apps.split('\n').length).toBeGreaterThan(4)
    } finally {
        home.cleanup()
    }
})

test('the width helpers cut at a word, wrap whole words and count right', () => {
    expect(cutAtWord('one two three four', 12)).toBe('one two…')
    expect(cutAtWord('short', 12)).toBe('short')
    expect(wrapCell('alpha beta gamma', 10)).toEqual(['alpha beta', 'gamma'])
    expect(plural(1, 'commit')).toBe('1 commit')
    expect(plural(2, 'commit')).toBe('2 commits')
    const rows = [['name', 'a long long long long long long reason that wraps']]
    expect(
        table(rows, undefined, [1])
            .split('\n')
            .every((l) => l.length <= 80),
    ).toBe(true)
})
