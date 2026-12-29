import { expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import { outdated } from '../src/detectors/deps/outdated.ts'
import { type GhWorld, ghCtx } from './gh-kit.ts'
import { makeRepo } from './kit.ts'

const NOW = '2026-12-15T12:00:00.000Z'
const days = (n: number): string =>
    new Date(Date.parse(NOW) - n * 86_400_000).toISOString()

const lock = (versions: Record<string, string>): string =>
    JSON.stringify({
        packages: {
            '': {},
            ...Object.fromEntries(
                Object.entries(versions).map(([name, version]) => [
                    `node_modules/${name}`,
                    { version },
                ]),
            ),
        },
    })

const BEFORE = { shop: '1.0.0', cart: '2.0.0' }

function robot(after: Record<string, string>, conclusion: string): GhWorld {
    return {
        pulls: [
            {
                number: 1,
                title: 'Bump',
                user: { login: 'dependabot[bot]', type: 'Bot' },
                draft: false,
                created_at: days(3),
                updated_at: days(3),
                html_url: 'https://github.com/o/r/pull/1',
                head: { sha: 'h1', ref: 'bot/bump' },
            },
        ],
        checks: {
            h1: [{ name: 'check', status: 'completed', conclusion }],
        },
        pullFiles: {
            1: [{ filename: 'package-lock.json', status: 'modified' }],
        },
        pullCommits: { 1: [{ author: { login: 'dependabot[bot]' } }] },
        contents: {
            'basesha:package-lock.json': lock(BEFORE),
            'h1:package-lock.json': lock({ ...BEFORE, ...after }),
        },
    }
}

const manifest = (dependencies: Record<string, string>): string =>
    JSON.stringify({ dependencies })

async function offered(
    world: GhWorld,
    files: Record<string, string> = {},
): Promise<string[]> {
    const repo = makeRepo({
        files: {
            'package.json': manifest({ shop: '^1.0.0', cart: '^2.0.0' }),
            'package-lock.json': lock(BEFORE),
            ...files,
        },
    })
    repo.git('remote', 'add', 'origin', 'git@github.com:o/r.git')
    const gh = ghCtx(NOW, world)
    const releases = (name: string, versions: string[]) => ({
        json: {
            name,
            'dist-tags': { latest: versions.at(-1) },
            versions: Object.fromEntries(versions.map((v) => [v, {}])),
            time: Object.fromEntries(versions.map((v) => [v, days(30)])),
        },
    })
    const registry = fakeCtx({
        fetch: {
            'https://registry.npmjs.org/shop': releases('shop', [
                '1.0.0',
                '1.0.1',
                '2.0.0',
            ]),
            'https://registry.npmjs.org/cart': releases('cart', [
                '2.0.0',
                '2.0.1',
            ]),
        },
    })
    const findings = await outdated.run(
        {
            id: 'app',
            name: 'app',
            path: repo.path,
            remote: 'o/r',
            defaultBranch: 'main',
            stacks: ['node'],
            tier: 'side',
            policy: {},
            paused: false,
            addedAt: NOW,
        },
        { ...gh, fetch: registry.fetch },
    )
    repo.cleanup()
    return findings.flatMap((f) =>
        (
            f.evidence as {
                packages: {
                    name: string
                    target: string
                    manifest: string
                }[]
            }
        ).packages.map(({ name, target, manifest }) =>
            manifest === 'package.json' ?
                `${name} ${target}`
            :   `${name} ${target} in ${manifest}`,
        ),
    )
}

test('what a green robot update already moves is not offered a second time', async () => {
    expect(await offered(robot({ shop: '1.0.1' }, 'success'))).toEqual([
        'cart 2.0.1',
        'shop 2.0.0',
    ])
    expect(await offered(robot({ shop: '2.0.0' }, 'success'))).toEqual([
        'cart 2.0.1',
        'shop 1.0.1',
    ])
})

test('a robot update that fails the checks leaves the program its own', async () => {
    expect(await offered(robot({ shop: '1.0.1' }, 'failure'))).toEqual([
        'cart 2.0.1',
        'shop 1.0.1',
        'shop 2.0.0',
    ])
})

test('a robot update in one folder leaves the other folder its own', async () => {
    expect(
        await offered(robot({ shop: '1.0.1' }, 'success'), {
            'web/package.json': manifest({ shop: '^1.0.0' }),
            'web/package-lock.json': lock({ shop: '1.0.0' }),
        }),
    ).toEqual([
        'cart 2.0.1',
        'shop 1.0.1 in web/package.json',
        'shop 2.0.0',
        'shop 2.0.0 in web/package.json',
    ])
})

test('folders sharing one lockfile share what a robot moves in it', async () => {
    expect(
        await offered(robot({ shop: '1.0.1' }, 'success'), {
            'web/package.json': manifest({ shop: '^1.0.0' }),
        }),
    ).toEqual(['cart 2.0.1', 'shop 2.0.0', 'shop 2.0.0 in web/package.json'])
})
