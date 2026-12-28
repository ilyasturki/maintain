import { expect, test } from 'bun:test'
import { withGitAccess } from '../src/core/access.ts'
import { GITHUB_HELPER_KEY } from '../src/core/git.ts'
import type { GithubApp } from '../src/core/github-app.ts'
import { PEM, claimsOf } from './fake-github.ts'
import { type FakeFetchFixture } from '../src/core/ctx.ts'
import { fakeCtx } from './kit.ts'

const gitEnv = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: GITHUB_HELPER_KEY,
    GIT_CONFIG_VALUE_0: '!gh auth git-credential',
}

test('a command gives the token, asked again when it expires, and never printed back', async () => {
    let asked = 0
    const ctx = fakeCtx({
        now: '2026-03-10T12:00:00.000Z',
        exec: {
            'sh -c give-token': () => ({
                stdout: JSON.stringify({
                    token: `TEST-token-${++asked}`,
                    expires_at: '2026-03-10T13:00:00.000Z',
                }),
            }),
            'gh api user': (_args, opts) => ({
                stdout: `as ${opts?.env?.GH_TOKEN}`,
            }),
            'git fetch': (_args, opts) => ({
                stderr: `${opts?.env?.GIT_CONFIG_VALUE_0} ${opts?.env?.MAINTAIN_GIT_TOKEN}`,
            }),
        },
    })
    const access = withGitAccess(ctx, {
        configDir: '/config',
        env: { MAINTAIN_GIT_TOKEN_COMMAND: 'give-token' },
    })
    expect((await access.exec('gh', ['api', 'user'])).stdout).toBe('as ***')
    const fetched = await access.exec('git', ['fetch'], { env: gitEnv })
    expect(fetched.stderr).toContain('$MAINTAIN_GIT_TOKEN')
    expect(fetched.stderr).not.toContain('TEST-token')
    expect(asked).toBe(1)
    ctx.advance(60 * 60_000)
    await access.exec('gh', ['api', 'user'])
    expect(asked).toBe(2)
})

test('a token file named in the settings that cannot be read stops the call', async () => {
    const access = withGitAccess(
        fakeCtx({
            files: { '/config/config.toml': '[git]\ntokenFile = "/nowhere"\n' },
        }),
        { configDir: '/config', env: {} },
    )
    const result = await access.exec('gh', ['api', 'user'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('git token')
})

test('a command that gives no token stops every call, not only the first', async () => {
    const ctx = fakeCtx({ exec: { 'sh -c give-token': { stdout: '\n' } } })
    const access = withGitAccess(ctx, {
        configDir: '/config',
        env: { MAINTAIN_GIT_TOKEN_COMMAND: 'give-token' },
    })
    for (const _ of [1, 2])
        expect(await access.exec('gh', ['api', 'user'])).toMatchObject({
            code: 1,
            stderr: expect.stringContaining('git token'),
        })
})

test('without a token source, git gets the sign-in the user already set up', async () => {
    const access = withGitAccess(
        fakeCtx({
            exec: {
                'git config --global -z --get-regexp ^credential\\.': {
                    stdout: 'credential.helper\nstore\0',
                },
                'git fetch': (_args, opts) => ({
                    stdout: `${opts?.env?.GIT_CONFIG_KEY_1}=${opts?.env?.GIT_CONFIG_VALUE_1}`,
                }),
            },
        }),
        { configDir: '/config', env: {} },
    )
    const result = await access.exec('git', ['fetch'], { env: gitEnv })
    expect(result.stdout).toBe('credential.helper=store')
})

const APP: GithubApp = {
    appId: 7,
    slug: 'maintain-test',
    pem: PEM,
    webhookSecret: null,
    public: false,
    installationId: 42,
    account: 'sam',
}

function withApp(
    app: Partial<GithubApp> = {},
    env: Record<string, string> = {},
    stderr = '',
) {
    const answer: FakeFetchFixture = {
        status: 201,
        json: {
            token: 'TEST-app-token',
            expires_at: '2026-03-10T13:00:00.000Z',
        },
    }
    const ctx = fakeCtx({
        now: '2026-03-10T12:00:00.000Z',
        files: { '/home/github-app.json': JSON.stringify({ ...APP, ...app }) },
        fetch: {
            'https://api.github.com/app/installations/42/access_tokens': answer,
        },
        exec: {
            'sh -c give-token': { stdout: 'TEST-setting' },
            'gh api user': (_args, opts) => ({
                code: stderr ? 1 : 0,
                stdout: Buffer.from(opts?.env?.GH_TOKEN ?? 'none').toString(
                    'hex',
                ),
                stderr,
            }),
        },
    })
    const access = withGitAccess(ctx, {
        configDir: '/config',
        home: '/home',
        env,
    })
    return {
        ctx,
        access,
        answer,
        asked: () => ctx.calls.flatMap((c) => (c.kind === 'fetch' ? c : [])),
        async seen() {
            const { stdout } = await access.exec('gh', ['api', 'user'])
            return Buffer.from(stdout, 'hex').toString()
        },
    }
}

test('the App signs in with a token of its installation, asked again before it ends', async () => {
    const { ctx, access, asked, seen } = withApp()
    expect(await Promise.all([seen(), seen()])).toEqual([
        'TEST-app-token',
        'TEST-app-token',
    ])
    const [call, ...more] = asked()
    expect(more).toEqual([])
    expect(call?.init?.method).toBe('POST')
    const headers = new Headers(call?.init?.headers)
    const at = Date.parse('2026-03-10T12:00:00.000Z') / 1000
    expect(
        claimsOf(headers.get('authorization')?.slice('Bearer '.length) ?? ''),
    ).toEqual({ iss: '7', iat: at - 60, exp: at + 540 })
    ctx.advance(58 * 60_000)
    await seen()
    expect(asked()).toHaveLength(1)
    ctx.advance(60_000)
    await seen()
    expect(asked()).toHaveLength(2)
    expect(await access.signIn?.()).toEqual({
        by: 'app',
        login: 'maintain-test[bot]',
    })
})

test('a token GitHub took back is asked for again', async () => {
    const { asked, seen } = withApp({}, {}, 'gh: Bad credentials (HTTP 401)')
    await seen()
    await seen()
    expect(asked()).toHaveLength(2)
})

test('a setting wins over the App, and an App not installed leaves the sign-in of the computer', async () => {
    const set = withApp({}, { MAINTAIN_GIT_TOKEN_COMMAND: 'give-token' })
    expect(await set.seen()).toBe('TEST-setting')
    expect(set.asked()).toEqual([])
    const bare = withApp({ installationId: null })
    expect(await bare.seen()).toBe('none')
    expect((await bare.access.signIn?.())?.by).toBe('computer')
})

test('a removed App stops the call, and never falls back on the sign-in of the computer', async () => {
    const { ctx, access, answer } = withApp()
    answer.status = 404
    const refused = await access.exec('gh', ['api', 'user'])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('connect GitHub again')
    answer.status = 502
    const silent = await access.exec('gh', ['api', 'user'])
    expect(silent.stderr).toContain('did not answer')
    expect(ctx.calls.filter((c) => c.kind === 'exec')).toEqual([])
})

test('a removed App holds back no app kept elsewhere than on GitHub', async () => {
    const { ctx, answer } = withApp()
    answer.status = 404
    const helpers: unknown[] = []
    const git = (stderr: string) => {
        const access = withGitAccess(
            {
                ...ctx,
                exec: async (_cmd, _args, opts) => {
                    helpers.push(opts?.env?.GIT_CONFIG_VALUE_0)
                    return {
                        code: stderr ? 128 : 0,
                        stdout: '',
                        stderr,
                        timedOut: false,
                    }
                },
            },
            { configDir: '/config', home: '/home', env: {} },
        )
        return access.exec('git', ['fetch'], { env: gitEnv })
    }
    expect((await git('')).code).toBe(0)
    const refused = await git(
        "could not read Username for 'https://github.com'",
    )
    expect(refused.code).toBe(128)
    expect(refused.stderr).toContain('connect GitHub again')
    expect(helpers).toEqual(['', ''])
})

test('the App connected while the program runs is used at once', async () => {
    const { ctx, seen } = withApp({ installationId: null })
    expect(await seen()).toBe('none')
    ctx.files['/home/github-app.json'] = JSON.stringify(APP)
    expect(await seen()).toBe('TEST-app-token')
})
