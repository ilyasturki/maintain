import { expect, test } from 'bun:test'
import { withGitAccess } from '../src/core/access.ts'
import { GITHUB_HELPER_KEY } from '../src/core/git.ts'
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
