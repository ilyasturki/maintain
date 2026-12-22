import { expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import { ConfigError } from '../src/core/errors.ts'
import {
    DEFAULT_POLICY,
    parseGlobalConfig,
    parseRepoConfig,
    resolvePolicy,
} from '../src/core/policy.ts'
import { DEFAULT_AUTO_MERGE } from '../src/core/policy-defaults.ts'
import type { App } from '../src/core/registry.ts'

const app: App = {
    id: 'a',
    name: 'a',
    path: '/repo/a',
    remote: null,
    defaultBranch: 'main',
    stacks: [],
    tier: 'side',
    policy: { maxAttempts: 3 },
    paused: false,
    addedAt: '',
}

test('defaults, global config, the app policy and .maintain.toml stack in that order', async () => {
    const ctx = fakeCtx({
        files: {
            '/cfg/config.toml':
                '[policy]\nmode = "propose"\nmaxFixesPerDay = 9\nmaxAttempts = 1\n',
            '/repo/a/.maintain.toml':
                'tier = "prod"\n[policy]\nmaxFixesPerDay = 2\nautoMerge = ["deps/outdated:patch"]\n',
        },
    })
    const { policy, tier } = await resolvePolicy(ctx, app, '/cfg')
    expect(tier).toBe('prod')
    expect(policy).toEqual({
        ...DEFAULT_POLICY,
        mode: 'propose',
        freedom: 'ask',
        maxAttempts: 3,
        maxFixesPerDay: 2,
        autoMerge: ['deps/outdated:patch'],
    })
})

test('without any file the policy is the default and the tier is the app tier', async () => {
    const { policy, tier } = await resolvePolicy(fakeCtx(), app, '/cfg')
    expect(tier).toBe('side')
    expect(policy).toEqual({
        ...DEFAULT_POLICY,
        autoMerge: DEFAULT_AUTO_MERGE,
        freedom: 'ask',
        maxAttempts: 3,
    })
})

test.each([
    [
        'tier = "gold"',
        /\.maintain\.toml: tier must be one of prod, side, archived/,
    ],
    [
        '[policy]\nmode = "yolo"',
        /policy\.mode must be one of report, propose, auto/,
    ],
    [
        '[policy]\nmaxAttempts = -1',
        /policy\.maxAttempts must be a whole number/,
    ],
    [
        '[policy]\nautoMerge = [1]',
        /policy\.autoMerge must be a list of finding kinds/,
    ],
    [
        '[policy]\nbudgetUsdPerFix = "a lot"',
        /policy\.budgetUsdPerFix must be a number/,
    ],
    ['[policy]\nsurprise = 1', /unknown key policy\.surprise/],
    ['colour = "red"', /unknown key colour/],
    ['tier = ', /not valid TOML/],
])('an invalid repo config names the key: %s', (text, message) => {
    expect(() => parseRepoConfig('.maintain.toml', text)).toThrow(ConfigError)
    expect(() => parseRepoConfig('.maintain.toml', text)).toThrow(message)
})

test('an invalid global config names the key and the file', () => {
    expect(() =>
        parseGlobalConfig('/cfg/config.toml', '[policy]\nmode = 3'),
    ).toThrow(
        '/cfg/config.toml: policy.mode must be one of report, propose, auto',
    )
})
