import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { SCHEMA_VERSION, migrate, openDb } from '../src/core/db.ts'
import {
    parseProdApp,
    withProdBlock,
    withoutProdBlock,
} from '../src/core/prod-config.ts'
import type { App } from '../src/core/registry.ts'
import { writeGlobal } from '../src/cli/prod.ts'
import {
    findVersionEndpoint,
    homepageOf,
    normaliseOrigin,
} from '../src/cli/prod-discover.ts'
import {
    type Home,
    type Repo,
    cli,
    fakeCtx,
    makeHome,
    makeRepo,
} from './kit.ts'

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
        const add = Bun.spawn(
            [
                'bun',
                join(import.meta.dirname, '../src/cli.ts'),
                'prod',
                'add',
                id,
                `http://localhost:${server.port}`,
            ],
            { env: { ...process.env, ...home.env }, stdout: 'pipe' },
        )
        expect(await add.exited).toBe(0)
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

test('a [prod] table in .maintain.toml is never used: only the owner config says what is probed', () => {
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
    expect(cli(home, ['prod', 'check', app()]).stderr).toContain('no [prod.')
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

async function cliAsync(
    args: string[],
): Promise<{ code: number; stdout: string }> {
    const child = Bun.spawn(
        ['bun', join(import.meta.dirname, '../src/cli.ts'), ...args],
        {
            env: { ...process.env, ...home.env },
            stdout: 'pipe',
            stderr: 'pipe',
        },
    )
    const stdout = await new Response(child.stdout).text()
    return { code: await child.exited, stdout }
}

function versionServer(routes: Record<string, unknown>): Bun.Server<undefined> {
    return Bun.serve({
        port: 0,
        fetch(request) {
            const body = routes[new URL(request.url).pathname]
            if (body === undefined) return new Response('no', { status: 404 })
            return Response.json(body)
        },
    })
}

test('addresses typed without a scheme become https, and a path or http is refused', () => {
    expect(normaliseOrigin('example.com', true)).toBe('https://example.com')
    expect(normaliseOrigin(' Example.com ', true)).toBe('https://example.com')
    expect(normaliseOrigin('https://example.com/en')).toBe(
        'https://example.com',
    )
    expect(normaliseOrigin('https://example.com/en', true)).toBeNull()
    expect(normaliseOrigin('http://example.com')).toBeNull()
    expect(normaliseOrigin('localhost:3000')).toBe('http://localhost:3000')
    expect(normaliseOrigin('nodots')).toBeNull()
})

test('the homepage comes from package.json or the stored owner/repo remote, scheme-less or not', async () => {
    const remote = {
        id: 'shop',
        path: '/work/shop',
        remote: 'acme/shop',
    } as App
    const ctx = fakeCtx({
        exec: {
            'gh api repos/acme/shop --jq .homepage': {
                stdout: 'shop.example.com\n',
            },
        },
    })
    expect(await homepageOf(ctx, remote)).toBe('https://shop.example.com')
    const local = fakeCtx({
        files: { '/work/shop/package.json': '{"homepage":"blog.example.com"}' },
    })
    expect(await homepageOf(local, remote)).toBe('https://blog.example.com')
    expect(await homepageOf(fakeCtx(), { ...remote, remote: null })).toBeNull()
})

test('the version endpoint is the first of four paths that answers json with a version or commit', async () => {
    const sha = versionServer({
        '/api/version': { version: '0.10.0', rev: 'd23450a2f1' },
    })
    const pkg = versionServer({ '/version.json': { version: 'v1.2.3' } })
    const none = versionServer({ '/healthz': { status: 'ok' } })
    try {
        const real = fakeCtx()
        real.fetch = (input, init) => fetch(input, init)
        expect(
            await findVersionEndpoint(real, `http://localhost:${sha.port}`),
        ).toEqual({ path: '/api/version', key: 'rev', compare: 'sha' })
        expect(
            await findVersionEndpoint(real, `http://localhost:${pkg.port}`),
        ).toEqual({ path: '/version.json', key: 'version', compare: 'package' })
        expect(
            await findVersionEndpoint(real, `http://localhost:${none.port}`),
        ).toBeNull()
    } finally {
        await sha.stop(true)
        await pkg.stop(true)
        await none.stop(true)
    }
})

test('prod add proposes the homepage and its version endpoint, and discover lists every app', async () => {
    const server = versionServer({ '/version': { sha: 'abc1234def' } })
    repo.write(
        'package.json',
        `{"name":"shop","homepage":"http://localhost:${server.port}/en"}`,
    )
    try {
        const id = app()
        const refused = await cliAsync(['prod', 'add', id])
        expect(refused.code).not.toBe(0)
        const added = await cliAsync(['prod', 'add', id, '--yes'])
        expect(added.code).toBe(0)
        const text = readFileSync(file(), 'utf8')
        expect(text).toContain(`urls = ["http://localhost:${server.port}"]`)
        expect(text).toContain(
            'path = "/version", key = "sha", compare = "sha"',
        )
        const again = JSON.parse(
            (await cliAsync(['prod', 'discover', '--json'])).stdout,
        )
        expect(again.proposals).toEqual([])
        expect((await cliAsync(['prod', 'remove', id])).code).toBe(0)
        const listed = JSON.parse(
            (await cliAsync(['prod', 'discover', '--json'])).stdout,
        )
        expect(listed.proposals[0]).toMatchObject({
            app: id,
            version: { path: '/version', compare: 'sha' },
        })
        expect(listed.accepted).toEqual([])
        expect(
            existsSync(file()) ? readFileSync(file(), 'utf8') : '',
        ).not.toContain(`[prod.${id}]`)
        const yes = JSON.parse(
            (await cliAsync(['prod', 'discover', '--yes', '--json'])).stdout,
        )
        expect(yes.accepted).toEqual([id])
        expect(readFileSync(file(), 'utf8')).toContain(`[prod.${id}]`)
    } finally {
        await server.stop(true)
    }
})

test('prod add into a config that already has a [prod] table and comments keeps one valid file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-prodw-'))
    try {
        const target = join(dir, 'config.toml')
        const before =
            '# mine\n[prod]\nversionLagHours = 12\n\n[web]\nbaseUrl = "https://m.example.com"\n'
        const next = writeGlobal(dir, target, before, 'shop', {
            urls: ['https://shop.example.com'],
        })
        expect(Bun.TOML.parse(next)).toEqual({
            prod: {
                versionLagHours: 12,
                shop: { urls: ['https://shop.example.com'] },
            },
            web: { baseUrl: 'https://m.example.com' },
        })
        expect(next).toContain('# mine')
    } finally {
        rmSync(dir, { recursive: true })
    }
})
