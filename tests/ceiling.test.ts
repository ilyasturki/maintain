import { expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import {
    DEFAULT_DEPS,
    DEFAULT_FIX_LIMITS,
    DEFAULT_POLICY,
    loadConfigs,
    resolveDepsConfig,
    resolveFixLimits,
    resolvePolicy,
} from '../src/core/policy.ts'
import { DEFAULT_AUTO_MERGE } from '../src/core/policy-defaults.ts'
import { loadProdConfig } from '../src/core/prod-config.ts'
import type { App } from '../src/core/registry.ts'
import {
    DAY_MS,
    DEFAULT_INTERVAL_MS,
    DEFAULT_SETTINGS,
    HOUR_MS,
    loadAppSettings,
} from '../src/core/settings.ts'
import type { Policy } from '../src/core/types.ts'

const base: App = {
    id: 'shop',
    name: 'shop',
    path: '/repo/shop',
    remote: null,
    defaultBranch: 'main',
    stacks: [],
    tier: 'side',
    policy: {},
    paused: false,
    addedAt: '',
}

type Setup = { app?: Partial<Policy>; global?: string; repo?: string }

function world(setup: Setup) {
    const app: App = { ...base, policy: setup.app ?? {} }
    const ctx = fakeCtx({
        files: {
            '/cfg/config.toml': setup.global ?? '',
            '/repo/shop/.maintain.toml': setup.repo ?? '',
        },
    })
    return { app, ctx }
}

async function policyOf(setup: Setup) {
    const { app, ctx } = world(setup)
    return resolvePolicy(ctx, app, '/cfg')
}

const CHOSEN_AUTO = { app: { mode: 'auto' as const } }

test('a repo cannot raise the mode the owner chose', async () => {
    const out = await policyOf({
        app: { mode: 'propose' },
        repo: '[policy]\nmode = "auto"\n',
    })
    expect(out.policy.mode).toBe('propose')
    expect(out.overreach).toEqual(['mode'])
})

test('a mode in config.toml only lowers the one chosen for the app', async () => {
    const lowered = await policyOf({
        app: { mode: 'auto' },
        global: '[policy]\nmode = "propose"\n',
    })
    expect(lowered.policy.mode).toBe('propose')
    const notRaised = await policyOf({
        app: { mode: 'propose' },
        global: '[policy]\nmode = "auto"\n',
    })
    expect(notRaised.policy.mode).toBe('propose')
})

test('a repo may lower the mode, and the chosen mode in the global config is the ceiling too', async () => {
    const lowered = await policyOf({
        app: { mode: 'auto' },
        repo: '[policy]\nmode = "propose"\n',
    })
    expect(lowered.policy.mode).toBe('propose')
    expect(lowered.overreach).toEqual([])
    const fromGlobal = await policyOf({
        global: '[policy]\nmode = "propose"\n',
        repo: '[policy]\nmode = "auto"\n',
    })
    expect(fromGlobal.policy.mode).toBe('propose')
    expect(fromGlobal.overreach).toEqual(['mode'])
})

test('an app with no chosen mode stays unchosen whatever its file says', async () => {
    for (const mode of ['report', 'propose', 'auto']) {
        const out = await policyOf({ repo: `[policy]\nmode = "${mode}"\n` })
        expect(out.modeChosen).toBe(false)
        expect(out.policy.mode).toBe('propose')
        expect(out.overreach).toEqual(mode === 'auto' ? ['mode'] : [])
    }
})

test('autoMerge in a repo can only name kinds the owner already allows', async () => {
    const narrower = await policyOf({
        ...CHOSEN_AUTO,
        repo: '[policy]\nautoMerge = ["deps/outdated:patch"]\n',
    })
    expect(narrower.policy.autoMerge).toEqual(['deps/outdated:patch'])
    expect(narrower.overreach).toEqual([])
    const none = await policyOf({
        ...CHOSEN_AUTO,
        repo: '[policy]\nautoMerge = []\n',
    })
    expect(none.policy.autoMerge).toEqual([])
    const wider = await policyOf({
        app: { mode: 'auto', autoMerge: ['deps/outdated:patch'] },
        repo: '[policy]\nautoMerge = ["deps/outdated:patch", "ci/missing", "deps/outdated:major"]\n',
    })
    expect(wider.policy.autoMerge).toEqual(['deps/outdated:patch'])
    expect(wider.overreach).toEqual(['autoMerge'])
    const owner = await policyOf({
        app: { mode: 'auto', autoMerge: ['ci/missing'] },
        repo: '[policy]\nautoMerge = ["ci/missing"]\n',
    })
    expect(owner.policy.autoMerge).toEqual(['ci/missing'])
    const unlisted = await policyOf({ ...CHOSEN_AUTO, repo: '' })
    expect(unlisted.policy.autoMerge).toEqual(DEFAULT_AUTO_MERGE)
})

test('agentAutoMerge in a repo can switch itself off but never on', async () => {
    const on = await policyOf({
        app: { mode: 'auto', agentAutoMerge: false },
        repo: '[policy]\nagentAutoMerge = true\n',
    })
    expect(on.policy.agentAutoMerge).toBe(false)
    expect(on.overreach).toEqual(['agentAutoMerge'])
    const off = await policyOf({
        app: { mode: 'auto', agentAutoMerge: true },
        repo: '[policy]\nagentAutoMerge = false\n',
    })
    expect(off.policy.agentAutoMerge).toBe(false)
    expect(off.overreach).toEqual([])
})

test.each([
    ['maxFixesPerDay', 5, 3, 9],
    ['maxAttempts', 2, 1, 4],
    ['budgetUsdPerFix', 2, 1, 50],
] as const)(
    '%s in a repo can only go below the owner value',
    async (key, own, lower, higher) => {
        const wider = await policyOf({ repo: `[policy]\n${key} = ${higher}\n` })
        expect(wider.policy[key]).toBe(own)
        expect(wider.overreach).toEqual([key])
        const narrower = await policyOf({
            repo: `[policy]\n${key} = ${lower}\n`,
        })
        expect(narrower.policy[key]).toBe(lower)
        expect(narrower.overreach).toEqual([])
        const raisedByOwner = await policyOf({
            app: { [key]: higher },
            repo: `[policy]\n${key} = ${higher}\n`,
        })
        expect(raisedByOwner.policy[key]).toBe(higher)
        expect(raisedByOwner.overreach).toEqual([])
    },
)

test('botPrMinAgeHours in a repo can only wait longer than the owner', async () => {
    const shorter = await policyOf({ repo: '[policy]\nbotPrMinAgeHours = 0\n' })
    expect(shorter.policy.botPrMinAgeHours).toBe(
        DEFAULT_POLICY.botPrMinAgeHours,
    )
    expect(shorter.overreach).toEqual(['botPrMinAgeHours'])
    const longer = await policyOf({ repo: '[policy]\nbotPrMinAgeHours = 72\n' })
    expect(longer.policy.botPrMinAgeHours).toBe(72)
    expect(longer.overreach).toEqual([])
})

test('botAuthors in a repo can only keep names the owner already trusts', async () => {
    const own = { botAuthors: ['alice'] }
    const widened = await policyOf({
        app: own,
        repo: '[policy]\nbotAuthors = ["alice", "mallory"]\n',
    })
    expect(widened.policy.botAuthors).toEqual(['alice'])
    expect(widened.overreach).toEqual(['botAuthors'])
    const empty = await policyOf({
        repo: '[policy]\nbotAuthors = ["mallory"]\n',
    })
    expect(empty.policy.botAuthors).toEqual([])
    const narrowed = await policyOf({
        app: own,
        repo: '[policy]\nbotAuthors = []\n',
    })
    expect(narrowed.policy.botAuthors).toEqual([])
    expect(narrowed.overreach).toEqual([])
})

test('botPrs in a repo only lowers what the mode allows', async () => {
    const raised = await policyOf({
        app: { mode: 'propose' },
        repo: '[policy]\nbotPrs = "merge"\n',
    })
    expect(raised.policy.botPrs).toBeUndefined()
    expect(raised.overreach).toEqual(['botPrs'])
    const lowered = await policyOf({
        app: { mode: 'auto' },
        repo: '[policy]\nbotPrs = "report"\n',
    })
    expect(lowered.policy.botPrs).toBe('report')
    expect(lowered.overreach).toEqual([])
})

async function limitsOf(setup: Setup) {
    const { app, ctx } = world(setup)
    return resolveFixLimits(ctx, app, '/cfg')
}

test.each([
    ['maxChangedLines', 100, 5000],
    ['maxFiles', 3, 500],
    ['dailyBudgetUsd', 1, 500],
    ['dailyAttempts', 2, 500],
    ['proofTimeoutMinutes', 5, 500],
] as const)(
    '[fix] %s in a repo can only go below the owner limit',
    async (key, lower, higher) => {
        const wider = await limitsOf({ repo: `[fix]\n${key} = ${higher}\n` })
        expect(wider[key]).toBe(DEFAULT_FIX_LIMITS[key])
        const narrower = await limitsOf({ repo: `[fix]\n${key} = ${lower}\n` })
        expect(narrower[key]).toBe(lower)
        const ownerRaised = await limitsOf({
            global: `[fix]\n${key} = ${higher}\n`,
            repo: `[fix]\n${key} = ${higher}\n`,
        })
        expect(ownerRaised[key]).toBe(higher)
        const { app, ctx } = world({ repo: `[fix]\n${key} = ${higher}\n` })
        expect((await loadConfigs(ctx, app, '/cfg')).overreach).toEqual([key])
    },
)

test('[fix] backoffMinutes in a repo can only wait longer', async () => {
    const shorter = await limitsOf({ repo: '[fix]\nbackoffMinutes = 1\n' })
    expect(shorter.backoffMinutes).toBe(DEFAULT_FIX_LIMITS.backoffMinutes)
    const longer = await limitsOf({ repo: '[fix]\nbackoffMinutes = 600\n' })
    expect(longer.backoffMinutes).toBe(600)
    const { app, ctx } = world({ repo: '[fix]\nbackoffMinutes = 1\n' })
    expect((await loadConfigs(ctx, app, '/cfg')).overreach).toEqual([
        'backoffMinutes',
    ])
})

test('[deps] minReleaseAgeDays in a repo can only wait longer, flakeMaxAgeDays is free', async () => {
    const { app, ctx } = world({
        repo: '[deps]\nminReleaseAgeDays = 0\nflakeMaxAgeDays = 365\n',
    })
    expect(await resolveDepsConfig(ctx, app)).toEqual({
        ...DEFAULT_DEPS,
        flakeMaxAgeDays: 365,
    })
    expect((await loadConfigs(ctx, app, '/cfg')).overreach).toEqual([
        'minReleaseAgeDays',
    ])
    const longer = world({ repo: '[deps]\nminReleaseAgeDays = 30\n' })
    expect(
        (await resolveDepsConfig(longer.ctx, longer.app)).minReleaseAgeDays,
    ).toBe(30)
})

async function settingsOf(setup: Setup, global = DEFAULT_SETTINGS) {
    const { app, ctx } = world(setup)
    return loadAppSettings(ctx, app, global)
}

test('[schedule] in a repo can only run a watcher less often', async () => {
    const faster = await settingsOf({ repo: '[schedule]\nci = "1m"\n' })
    expect(faster.intervalMs.ci).toBe(DEFAULT_INTERVAL_MS.ci)
    expect(faster.overreach).toEqual(['schedule.ci'])
    const slower = await settingsOf({ repo: '[schedule]\nci = "2d"\n' })
    expect(slower.intervalMs.ci).toBe(2 * DAY_MS)
    expect(slower.overreach).toEqual([])
    const ownerSlow = { ...DEFAULT_SETTINGS, schedule: { ci: 6 * HOUR_MS } }
    const belowOwner = await settingsOf(
        { repo: '[schedule]\nci = "1h"\n' },
        ownerSlow,
    )
    expect(belowOwner.intervalMs.ci).toBe(6 * HOUR_MS)
    expect(belowOwner.overreach).toEqual(['schedule.ci'])
})

test('[watchers] in a repo can switch a watcher off but not back on', async () => {
    const off = await settingsOf({ repo: '[watchers]\nci = false\n' })
    expect(off.watcherOn.ci).toBe(false)
    expect(off.overreach).toEqual([])
    const ownerOff = { ...DEFAULT_SETTINGS, watchers: { ci: false } }
    const on = await settingsOf({ repo: '[watchers]\nci = true\n' }, ownerOff)
    expect(on.watcherOn.ci).toBe(false)
    expect(on.overreach).toEqual(['watchers.ci'])
})

test('[detectors] in a repo can switch a detector off but not back on', async () => {
    const off = await settingsOf({
        repo: '[detectors]\n"hygiene/no-readme" = false\n',
    })
    expect(off.detectorOff.has('hygiene/no-readme')).toBe(true)
    const ownerOff = {
        ...DEFAULT_SETTINGS,
        detectors: { 'hygiene/no-readme': false },
    }
    const on = await settingsOf(
        { repo: '[detectors]\n"hygiene/no-readme" = true\n' },
        ownerOff,
    )
    expect(on.detectorOff.has('hygiene/no-readme')).toBe(true)
    expect(on.overreach).toEqual(['detectors.hygiene/no-readme'])
})

test('a [prod] table in a repo is ignored and reported, only the owner config says what is probed', async () => {
    const repo = '[prod]\nurls = ["https://shop.example.com"]\n'
    const settings = await settingsOf({ repo })
    expect(settings.overreach).toEqual(['prod'])
    const { app, ctx } = world({ repo })
    expect(await loadProdConfig(ctx, app, '/cfg')).toBeNull()
    const own = world({
        global: '[prod.shop]\nurls = ["https://owner.example.com"]\n',
        repo,
    })
    expect((await loadProdConfig(own.ctx, own.app, '/cfg'))?.urls).toEqual([
        'https://owner.example.com',
    ])
})

test('keys that grant nothing are the repo’s to set: tier, verify, security and release', async () => {
    const { app, ctx } = world({
        repo: 'tier = "archived"\n[verify]\ncommand = "make test"\n[security]\nallow = ["a/**"]\n[release]\npaths = ["pkg"]\n',
    })
    const out = await resolvePolicy(ctx, app, '/cfg')
    expect(out.tier).toBe('archived')
    expect(out.overreach).toEqual([])
    const { repo } = await loadConfigs(ctx, app, '/cfg')
    expect(repo.verify).toEqual(['sh', '-c', 'make test'])
    expect(repo.security.allow).toEqual(['a/**'])
    const settings = await settingsOf({
        repo: '[release]\npaths = ["pkg"]\n',
    })
    expect(settings.overreach).toEqual([])
})
