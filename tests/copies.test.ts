import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import { addCopy, parseAddress, refreshCopy } from '../src/core/copies.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { guessUrl } from '../src/core/web-address.ts'
import { fakeCtx, git, makeHome, makeRepo } from './kit.ts'

const cleanups: (() => unknown)[] = []
afterEach(() => {
    for (const clean of cleanups.splice(0).toReversed()) clean()
})

test('an address may be written the ways people paste one', () => {
    for (const given of [
        'TEST-someone/notes',
        'github.com/TEST-someone/notes',
        'https://github.com/TEST-someone/notes/tree/main',
        'https://github.com/TEST-someone/notes.git',
    ])
        expect(parseAddress(given)).toEqual({
            url: 'https://github.com/TEST-someone/notes.git',
            name: 'notes',
            github: 'TEST-someone/notes',
        })
    expect(parseAddress('git@github.com:TEST-someone/notes.git')).toEqual({
        url: 'git@github.com:TEST-someone/notes.git',
        name: 'notes',
        github: 'TEST-someone/notes',
    })
    expect(parseAddress('https://git.example/team/notes.git').github).toBe(null)
    for (const given of [
        'notes',
        'ext::sh -c id',
        '--upload-pack=id',
        'https://someone:secret@git.example/notes.git',
    ])
        expect(() => parseAddress(given)).toThrow()
})

test('adding an address makes one copy of the tool, kept up to date', async () => {
    const home = makeHome()
    const repo = makeRepo({
        remote: true,
        files: {
            'package.json': '{"homepage":"https://notes.example/about"}',
        },
    })
    cleanups.push(
        () => home.cleanup(),
        () => repo.cleanup(),
    )
    const db = openDb(':memory:')
    const ctx = realCtx({ quiet: true })
    const address = repo.remotePath as string

    const first = await addCopy(db, ctx, home.path, address)
    expect(first.created).toBe(true)
    expect(first.app.path).toContain(join('apps', 'origin'))
    expect(first.app.url).toBe('https://notes.example/')
    expect((await addCopy(db, ctx, home.path, address)).created).toBe(false)

    repo.commit('feat: more', { 'more.txt': 'more' })
    repo.git('push', '-q', 'origin', 'main')
    await refreshCopy(ctx, first.app)
    expect(readFileSync(join(first.app.path, 'more.txt'), 'utf8')).toBe('more')
    expect(git(first.app.path, 'status', '--porcelain')).toBe('')
})

const guess = (files: Record<string, string>) =>
    guessUrl(
        fakeCtx({
            files: Object.fromEntries(
                Object.entries(files).map(([name, text]) => [
                    join('/app', name),
                    text,
                ]),
            ),
        }),
        '/app',
    )

test('the web address is read from the deployment files', async () => {
    expect(await guess({ CNAME: 'notes.example\n' })).toBe(
        'https://notes.example',
    )
    expect(
        await guess({
            'wrangler.toml':
                'routes = [{ pattern = "n.example", custom_domain = true }]',
        }),
    ).toBe('https://n.example')
    expect(await guess({ 'fly.toml': 'app = "test-notes"\n' })).toBe(
        'https://test-notes.fly.dev',
    )
    expect(
        await guess({
            'package.json': '{"homepage":"https://github.com/a/b#readme"}',
        }),
    ).toBe(null)
})
