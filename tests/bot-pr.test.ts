import type { Policy } from '../src/core/types.ts'
import { afterEach, expect, test } from 'bun:test'
import { ciBotPr } from '../src/detectors/ci/pulls.ts'
import { allowedBy } from '../src/detectors/ci/bot-pr-gates.ts'
import {
    classify,
    diffVersions,
    readVersions,
} from '../src/detectors/ci/bot-pr-versions.ts'
import { DEFAULT_POLICY } from '../src/core/policy.ts'
import {
    type GhWorld,
    apiRun,
    appOf,
    ghCtx,
    githubRepoFixture,
} from './gh-kit.ts'
import { type Repo, makeRepo } from './kit.ts'

const repos: Repo[] = []
function repo(spec: Parameters<typeof makeRepo>[0] = {}): Repo {
    const r = makeRepo(spec)
    githubRepoFixture(r)
    repos.push(r)
    return r
}
afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup()
})

const NOW = '2026-03-10T12:00:00.000Z'
const days = (n: number): string =>
    new Date(Date.parse(NOW) - n * 86_400_000).toISOString()
const green = [{ name: 'check', status: 'completed', conclusion: 'success' }]
const red = [{ name: 'check', status: 'completed', conclusion: 'failure' }]

const lock = (versions: Record<string, string>): string =>
    JSON.stringify({
        lockfileVersion: 3,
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

type Spec = {
    n?: number
    author?: string
    created?: string
    before?: Record<string, string>
    after?: Record<string, string>
    files?: { filename: string; status?: string; patch?: string }[]
    commits?: (string | null)[]
    checks?: typeof green
    draft?: boolean
    mergeable?: boolean | null
}

function scenario(...specs: Spec[]): GhWorld {
    const world: Required<
        Pick<
            GhWorld,
            'pulls' | 'checks' | 'pullFiles' | 'pullCommits' | 'pullDetail'
        >
    > & { contents: Record<string, string> } = {
        pulls: [],
        checks: {},
        pullFiles: {},
        pullCommits: {},
        pullDetail: {},
        contents: { 'main:package-lock.json': lock({ shop: '1.0.0' }) },
    }
    for (const spec of specs) {
        const n = spec.n ?? 1
        const author = spec.author ?? 'dependabot[bot]'
        world.pulls.push({
            number: n,
            title: `Bump things in #${n}`,
            user: {
                login: author,
                type: author.endsWith('[bot]') ? 'Bot' : 'User',
            },
            draft: spec.draft ?? false,
            created_at: spec.created ?? days(3),
            updated_at: spec.created ?? days(3),
            html_url: `https://github.com/o/r/pull/${n}`,
            head: { sha: `h${n}`, ref: `bot/bump-${n}` },
        })
        world.checks[`h${n}`] = spec.checks ?? green
        world.pullFiles[n] = spec.files ?? [
            { filename: 'package-lock.json', status: 'modified' },
        ]
        world.pullCommits[n] = (spec.commits ?? [author]).map((login) => ({
            author: login ? { login } : null,
        }))
        world.pullDetail[n] = {
            mergeable: spec.mergeable === undefined ? true : spec.mergeable,
        }
        world.contents[`basesha:package-lock.json`] = lock(
            spec.before ?? { shop: '1.0.0', cart: '2.3.4' },
        )
        world.contents[`h${n}:package-lock.json`] = lock(
            spec.after ?? { shop: '1.0.1', cart: '2.3.5' },
        )
    }
    return world
}

async function run(
    world: GhWorld,
    files: Record<string, string> = {},
    policy: Partial<Policy> = {},
) {
    const r = repo({ files })
    return ciBotPr.run(appOf(r, { policy }), ghCtx(NOW, world))
}

const evidenceOf = (
    f: { evidence: unknown } | undefined,
): Record<string, unknown> => (f?.evidence ?? {}) as Record<string, unknown>
const reasonOf = (f: { evidence: unknown }): string =>
    (f.evidence as { reason: string }).reason

test('a green robot lockfile bump of two packages is safe to merge alone, with every gate shown', async () => {
    const [f, ...rest] = await run(scenario({}))
    expect(rest).toEqual([])
    expect(f).toMatchObject({ kind: 'bot-pr', subject: '#1', fix: 'merge-pr' })
    expect(f?.title).toBe('Bring in the ready update of cart, shop')
    expect(f?.detail).toContain('patch update of 2 packages')
    expect(f?.evidence).toMatchObject({
        action: 'merge',
        class: 'patch',
        sha: 'h1',
        headRef: 'bot/bump-1',
    })
    const gates = evidenceOf(f).gates as { name: string; ok: boolean }[]
    expect(gates.map((g) => g.name)).toEqual([
        'from a trusted robot',
        'only the robot pushed',
        'only dependency files change',
        'patch or minor updates only',
        'nothing goes back to an older version',
        'every check is green',
        'the default branch is green',
        'not a draft',
        'can be merged',
        'old enough',
    ])
    expect(gates.every((g) => g.ok)).toBe(true)
})

test('a minor bump is merged alone as a minor update', async () => {
    const [f] = await run(scenario({ after: { shop: '1.1.0', cart: '2.3.4' } }))
    expect(f?.evidence).toMatchObject({ action: 'merge', class: 'minor' })
})

test('the class comes from the versions, never from the title', async () => {
    const world = scenario({ after: { shop: '2.0.0', cart: '2.3.4' } })
    ;(world.pulls as { title: string }[])[0]!.title = 'chore: bump shop patch'
    const [f] = await run(world)
    expect(f?.title).toBe('Move shop to its new version 2.0.0')
    expect(reasonOf(f as never)).toBe('major update of shop (1.0.0 to 2.0.0)')
})

test('a major update is reported with its reason and offered for a yes, never merged alone', async () => {
    const [f] = await run(scenario({ after: { shop: '2.0.0', cart: '2.3.4' } }))
    expect(f).toMatchObject({ fix: 'merge-pr' })
    expect(f?.title).toBe('Move shop to its new version 2.0.0')
    expect(evidenceOf(f).action).toBe('ask')
})

test('two old updates to clear away are each named', async () => {
    const found = await run(
        scenario(
            { n: 1, created: days(5), after: { shop: '1.0.1', cart: '2.3.4' } },
            { n: 2, created: days(4), after: { shop: '1.0.0', cart: '2.3.5' } },
            { n: 3, created: days(3), after: { shop: '1.0.2', cart: '2.3.4' } },
            { n: 4, created: days(3), after: { shop: '1.0.0', cart: '2.3.6' } },
        ),
    )
    const titles = found
        .filter((f) => evidenceOf(f).action === 'close')
        .map((f) => f.title)
    expect(titles).toEqual([
        'Clear away the old update of shop to 1.0.1, no longer needed',
        'Clear away the old update of cart to 2.3.5, no longer needed',
    ])
})

test('a zero-major minor bump counts as breaking', async () => {
    expect(classify('0.4.1', '0.5.0')).toBe('major')
    expect(classify('0.4.1', '0.4.2')).toBe('patch')
    expect(classify('1.2.3', '1.3.0')).toBe('minor')
    expect(classify('2.0.0', '1.9.0')).toBe('major')
    expect(classify('1.0.0', 'latest')).toBe('major')
})

test('a pull request that also touches a source file is not merged alone', async () => {
    const [f] = await run(
        scenario({
            files: [
                { filename: 'package-lock.json', status: 'modified' },
                { filename: 'src/index.ts', status: 'modified' },
            ],
        }),
    )
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toContain('src/index.ts')
})

test('a workflow file is not a dependency file', async () => {
    const [f] = await run(
        scenario({
            files: [
                { filename: 'package-lock.json', status: 'modified' },
                { filename: '.github/workflows/ci.yml', status: 'modified' },
            ],
        }),
    )
    expect(f).toMatchObject({ fix: 'none' })
})

test('a nix file passes only when every changed line is a pinned hash', async () => {
    const hashOnly = '@@\n-  hash = "sha256-AAAA=";\n+  hash = "sha256-BBBB=";'
    const [safe] = await run(
        scenario({
            files: [
                { filename: 'package-lock.json', status: 'modified' },
                { filename: 'pkg.nix', status: 'modified', patch: hashOnly },
            ],
        }),
    )
    expect(safe).toMatchObject({ fix: 'merge-pr' })
    const [unsafe] = await run(
        scenario({
            files: [
                { filename: 'package-lock.json', status: 'modified' },
                {
                    filename: 'pkg.nix',
                    status: 'modified',
                    patch: `${hashOnly}\n+  buildPhase = "curl evil";`,
                },
            ],
        }),
    )
    expect(unsafe).toMatchObject({ fix: 'none' })
    expect(reasonOf(unsafe as never)).toContain('pkg.nix')
})

test('a commit by someone else on the branch blocks the merge', async () => {
    const [f] = await run(scenario({ commits: ['dependabot[bot]', 'someone'] }))
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toBe(
        '1 commit on the branch is not by dependabot[bot]',
    )
})

test('a commit with no GitHub account blocks the merge', async () => {
    const [f] = await run(scenario({ commits: ['dependabot[bot]', null] }))
    expect(f).toMatchObject({ fix: 'none' })
})

test('a lockfile the tool cannot read blocks the merge', async () => {
    const world = scenario({
        files: [{ filename: 'bun.lockb', status: 'modified' }],
    })
    world.contents = { ...world.contents, 'main:bun.lockb': 'binary' }
    const [f] = await run(world)
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toContain('bun.lockb')
})

test('a changed pull request with no readable version change blocks the merge', async () => {
    const [f] = await run(
        scenario({
            before: { shop: '1.0.0' },
            after: { shop: '1.0.0' },
        }),
    )
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toBe(
        'no version change could be read from the files',
    )
})

test('a red check keeps a green-only rule: no merge and a red finding after 3 days', async () => {
    const [f] = await run(scenario({ checks: red, created: days(4) }))
    expect(f).toMatchObject({ fix: 'none' })
    expect(f?.detail).toContain('check is failing')
})

test('a pull request with no checks at all is not merged alone', async () => {
    const world = scenario({})
    world.checks = { h1: [] }
    expect(await run(world)).toEqual([])
})

test('a red default branch blocks the merge', async () => {
    const world = scenario({})
    world.runs = [
        apiRun({
            id: 5,
            conclusion: 'failure',
            createdAt: days(1),
            updatedAt: days(1),
            sha: 'zzz',
        }),
    ]
    const [f] = await run(world)
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toBe('CI is red on main')
})

test('a conflicting or unsettled pull request is not merged alone', async () => {
    const [conflict] = await run(scenario({ mergeable: false }))
    expect(reasonOf(conflict as never)).toBe(
        'it conflicts with the default branch',
    )
    const [unknown] = await run(scenario({ mergeable: null }))
    expect(reasonOf(unknown as never)).toBe(
        'GitHub has not worked out yet whether it can merge',
    )
})

test('draft pull requests are ignored', async () => {
    expect(await run(scenario({ draft: true }))).toEqual([])
})

test('the cooldown is a policy number and shows in plain words', async () => {
    const [f] = await run(scenario({ created: days(2) }), {
        '.maintain.toml': '[policy]\nbotPrMinAgeHours = 72\n',
    })
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toBe('48 hours old, the cooldown is 72')
})

test('a human account named in botAuthors is judged like a robot', async () => {
    const world = scenario({ author: 'alice' })
    expect(await run(world)).toEqual([])
    const [f] = await run(world, {}, { botAuthors: ['alice'] })
    expect(f).toMatchObject({ fix: 'merge-pr', subject: '#1' })
})

test('a robot outside the list never merges alone', async () => {
    const [f] = await run(
        scenario({ author: 'acme-bot[bot]', commits: ['acme-bot[bot]'] }),
    )
    expect(f).toMatchObject({ fix: 'none' })
    expect(reasonOf(f as never)).toBe(
        'acme-bot[bot] is not on the list of robots',
    )
})

test('a robot pull request replaced by a newer one for the same packages is closed', async () => {
    const found = await run(
        scenario(
            { n: 1, created: days(5), after: { shop: '1.0.1', cart: '2.3.4' } },
            { n: 2, created: days(2), after: { shop: '1.0.2', cart: '2.3.4' } },
        ),
    )
    const old = found.find((f) => f.subject === '#1')
    expect(old).toMatchObject({ fix: 'merge-pr' })
    expect(old?.evidence).toMatchObject({
        action: 'close',
        class: 'close',
        replacedBy: 2,
    })
    expect(old?.title).toBe(
        'Clear away the old update of shop to 1.0.1, no longer needed',
    )
    expect(found.find((f) => f.subject === '#2')?.evidence).toMatchObject({
        action: 'merge',
    })
})

test('a pull request whose target file is gone from the default branch is closed', async () => {
    const world = scenario({})
    delete world.contents?.['main:package-lock.json']
    const [f] = await run(world)
    expect(f?.evidence).toMatchObject({
        action: 'close',
        missingFile: 'package-lock.json',
    })
    expect(reasonOf(f as never)).toBe(
        'package-lock.json no longer exists on main, so there is nothing to update',
    )
})

test("a person's pull request is never closed as dead", async () => {
    const found = await run(
        scenario(
            {
                n: 1,
                author: 'alice',
                commits: ['alice'],
                created: days(5),
            },
            { n: 2, created: days(2) },
        ),
    )
    expect(found.map((f) => f.subject)).toEqual(['#2'])
})

test('the switch can only lower what the mode allows', () => {
    const auto = { ...DEFAULT_POLICY, mode: 'auto' as const }
    expect(allowedBy(auto)).toBe('merge')
    expect(allowedBy({ ...auto, botPrs: 'propose' })).toBe('propose')
    expect(allowedBy({ ...auto, botPrs: 'report' })).toBe('report')
    const propose = { ...DEFAULT_POLICY, mode: 'propose' as const }
    expect(allowedBy({ ...propose, botPrs: 'merge' })).toBe('propose')
    expect(allowedBy({ ...DEFAULT_POLICY, botPrs: 'merge' })).toBe('propose')
})

const flake = (rev: string) =>
    JSON.stringify({
        nodes: {
            root: {},
            nixpkgs: { locked: { rev, type: 'github' } },
        },
    })

const pnpmList = (key: string) =>
    `lockfileVersion: 5.4\n\npackages:\n\n  ${key}:\n    dev: false\n`

test('a pnpm list in a form that is not read is not taken for an empty one', () => {
    const read = (key: string) => readVersions('pnpm-lock.yaml', pnpmList(key))
    expect(read('/shop/1.0.0')).toBeNull()
    expect(read('/@our/shop/1.0.0_react@17.0.2')).toBeNull()
    expect(read('/shop@1.0.0')?.get('shop')).toEqual(['1.0.0'])
    expect(read("'@our/shop@1.0.0'")?.get('@our/shop')).toEqual(['1.0.0'])
})

test('versions are read from manifests and lockfiles, and flake inputs count as patches', () => {
    const before = readVersions(
        'package.json',
        '{"dependencies":{"shop":"^1.0.0"}}',
    )
    const after = readVersions(
        'package.json',
        '{"dependencies":{"shop":"^1.2.0","cart":"^1.0.0"}}',
    )
    const changes = diffVersions(before as never, after as never, true)
    expect(changes.find((c) => c.name === 'shop')?.class).toBe('minor')
    expect(changes.find((c) => c.name === 'cart')?.class).toBe('major')
    const moved = diffVersions(
        readVersions('flake.lock', flake('aaa1111')) as never,
        readVersions('flake.lock', flake('bbb2222')) as never,
        false,
    )
    expect(moved).toHaveLength(1)
    expect(moved[0]).toMatchObject({
        name: 'flake input nixpkgs',
        class: 'patch',
    })
})

test('a zero cooldown judges a pull request that is minutes old', async () => {
    const young = scenario({
        created: new Date(Date.parse(NOW) - 600_000).toISOString(),
    })
    expect(await run(young)).toEqual([])
    const [f] = await run(young, {}, { botPrMinAgeHours: 0 })
    expect(f).toMatchObject({ fix: 'merge-pr' })
})

test('a pull request opened by its own GitHub App is not a robot’s, even when that name is trusted', async () => {
    const world = scenario({ author: 'maintain-test[bot]' })
    const app = appOf(repo(), {
        policy: { botAuthors: ['maintain-test[bot]'] },
    })
    const look = (login: string) =>
        ciBotPr.run(app, {
            ...ghCtx(NOW, world),
            signIn: async () => ({ by: 'app', login }),
        })
    expect(await look('maintain-test[bot]')).toEqual([])
    expect(await look('someone-else[bot]')).toHaveLength(1)
})
