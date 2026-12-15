import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadToken } from '../src/api/token.ts'
import { realCtx } from '../src/core/ctx.ts'

const ctx = realCtx({ quiet: true })

test('with no token given the web page gets a generated one, kept private and stable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-token-'))
    const first = await loadToken(
        ctx,
        join(dir, 'config'),
        {},
        join(dir, 'data'),
    )
    expect(first.token).toMatch(/^[0-9a-f]{64}$/)
    expect(first.generatedAt).toBe(join(dir, 'data', 'web-token'))
    expect(readFileSync(first.generatedAt as string, 'utf8').trim()).toBe(
        first.token,
    )
    expect(statSync(first.generatedAt as string).mode & 0o777).toBe(0o600)
    const second = await loadToken(
        ctx,
        join(dir, 'config'),
        {},
        join(dir, 'data'),
    )
    expect(second).toEqual({ token: first.token, generatedAt: null })
})

test('MAINTAIN_TOKEN wins over the generated token and writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-token-'))
    const given = await loadToken(
        ctx,
        join(dir, 'config'),
        { MAINTAIN_TOKEN: ' TEST-given ' },
        join(dir, 'data'),
    )
    expect(given).toEqual({ token: 'TEST-given', generatedAt: null })
    expect(() => statSync(join(dir, 'data', 'web-token'))).toThrow()
})
