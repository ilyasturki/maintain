import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { SCHEMA_VERSION, migrate, openDb } from '../src/core/db.ts'
import { SCHEMA_VERSION, openDb } from '../src/core/db.ts'
import {
    parseProdApp,
    withProdBlock,
    withoutProdBlock,
} from '../src/core/prod-config.ts'
import { type Home, type Repo, cli, makeHome, makeRepo } from './kit.ts'

let home: Home
let repo: Repo

beforeEach(() => {
    home = makeHome()
    repo = makeRepo({ files: { 'package.json': '{"name":"shop"}' } })
    expect(cli(home, ['add', repo.path]).code).toBe(0)
})
afterEach(() => {
    home.cleanup()
    repo.cleanup()
})

const app = () =>
    cli(home, ['apps', '--json']).stdout.match(/"id": "([^"]+)"/)![1]!
const file = () => join(home.path, 'config', 'maintain', 'config.toml')

test('prod add, list and remove write the global config', () => {
    const id = app()
    const add = cli(home, [
        'prod',
        'add',
        id,
        'https://shop.example.com',
        '--path',
        '/',
        '--path',
        '/pricing',
        '--expect',
        'Welcome',
        '--version-path',
        '/v.json',
        '--version-key',
        'version',
        '--compare',
        'sha',
    ])
    expect(add.stderr).toBe('')
    expect(add.code).toBe(0)
    const text = readFileSync(file(), 'utf8')
    expect(text).toContain(`[prod.${id}]`)
    expect(text).toContain('paths = ["/", "/pricing"]')
    const list = JSON.parse(cli(home, ['prod', 'list', '--json']).stdout)
    expect(list.apps[0]).toMatchObject({
        app: id,
        urls: ['https://shop.example.com'],
        version: { compare: 'sha' },
    })
    expect(cli(home, ['prod', 'remove', id]).code).toBe(0)
    expect(readFileSync(file(), 'utf8')).not.toContain('[prod.')
    expect(cli(home, ['prod', 'list']).stdout).toContain('no app is watched')
})

test('prod add refuses a plain http url, a path in the url and a half version', () => {
    const id = app()
    expect(
        cli(home, ['prod', 'add', id, 'http://shop.example.com']).code,
    ).not.toBe(0)
    expect(
        cli(home, ['prod', 'add', id, 'https://shop.example.com/x']).code,
    ).not.toBe(0)
    expect(
        cli(home, [
            'prod',
            'add',
            id,
            'https://shop.example.com',
            '--version-path',
            '/v',
        ]).code,
    ).toBe(2)
    expect(existsSync(file())).toBe(false)
})

test('prod add with no url proposes the package.json homepage and needs --yes', () => {
    repo.commit('docs: homepage', {
        'package.json':
            '{"name":"shop","homepage":"https://shop.example.com/about"}',
    })
    const id = app()
    const refused = cli(home, ['prod', 'add', id])
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('https://shop.example.com')
    expect(existsSync(file())).toBe(false)
    expect(cli(home, ['prod', 'add', id, '--yes']).code).toBe(0)
    expect(readFileSync(file(), 'utf8')).toContain(
        'urls = ["https://shop.example.com"]',
    )
})

test('status says unwatched for a prod app with no table', () => {
    const id = app()
    expect(cli(home, ['tier', id, 'prod']).code).toBe(0)
    expect(cli(home, ['status']).stdout).toContain('unwatched')
    cli(home, ['prod', 'add', id, 'https://shop.example.com'])
    expect(cli(home, ['status']).stdout).not.toContain('unwatched')
})

test('prod check against a local server prints each probe and the request count', async () => {
    const server = Bun.serve({
        port: 0,
        fetch: () =>
            new Response('<html><title>Shop</title></html>', {
                headers: { 'content-type': 'text/html' },
            }),
    })
    try {
        const id = app()
        expect(
            cli(home, ['prod', 'add', id, `http://localhost:${server.port}`])
                .code,
        ).toBe(0)
        const child = Bun.spawn(
            [
                'bun',
                join(import.meta.dirname, '../src/cli.ts'),
                'prod',
                'check',
                id,
                '--json',
            ],
            {
                env: { ...process.env, ...home.env },
                stdout: 'pipe',
                stderr: 'pipe',
            },
        )
        const report = JSON.parse(await new Response(child.stdout).text())
        expect(report.checks.map((c: { id: string }) => c.id)).toContain(
            'prod/exposed',
        )
        expect(report.requests).toBeGreaterThan(0)
        expect(report.requests).toBeLessThan(15)
    } finally {
        await server.stop(true)
    }
})

test('a [prod] table in .maintain.toml is accepted and unknown keys are refused', () => {
    expect(
        parseProdApp(
            'f',
            { urls: ['https://a.example.com'], paths: ['/'] },
            'prod.',
        ),
    ).toMatchObject({ urls: ['https://a.example.com'] })
    expect(() => parseProdApp('f', { url: 'x' }, 'prod.')).toThrow()
    repo.commit('chore: prod table', {
        '.maintain.toml': '[prod]\nurls = ["https://shop.example.com"]\n',
    })
    expect(cli(home, ['prod', 'check', app()]).stderr).not.toContain(
        'no [prod.',
    )
})

test('block helpers replace and remove one app without touching the others', () => {
    const one = withProdBlock('[schedule]\nprod = "5m"\n', 'a', {
        urls: ['https://a.example.com'],
    })
    const two = withProdBlock(one, 'b', { urls: ['https://b.example.com'] })
    const again = withProdBlock(two, 'a', { urls: ['https://c.example.com'] })
    expect(again).toContain('https://c.example.com')
    expect(again).not.toContain('https://a.example.com')
    expect(again).toContain('[schedule]')
    expect(withoutProdBlock(again, 'b')).not.toContain('b.example.com')
})

test('the database migration keeps attempts and accepts the prod watcher', () => {
    const path = join(home.path, 'migrate.db')
    const db = new Database(path, { create: true, strict: true })
    migrate(db, 4)
    db.run(
        "INSERT INTO apps (id, name, path, stacks, tier, policy, added_at, default_branch, paused) VALUES ('a','a','/a','[]','prod','{}','t','main',0)",
    )
    db.close()
    const reopened = openDb(path)
    expect(reopened.query('PRAGMA user_version').get()).toMatchObject({
        user_version: SCHEMA_VERSION,
    })
    expect(
        reopened.query("SELECT id FROM apps WHERE id = 'a'").get(),
    ).not.toBeNull()
    reopened.close()
})
