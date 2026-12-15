import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { UserError } from '../src/core/errors.ts'
import {
    addApp,
    findApp,
    listApps,
    parseRemote,
    removeApp,
} from '../src/core/registry.ts'
import { makeHome, makeRepo } from './kit.ts'

test('parseRemote reads owner/name from the usual URL forms and refuses paths', () => {
    expect(parseRemote('git@github.com:ilyasturki/maintain.git')).toBe(
        'ilyasturki/maintain',
    )
    expect(parseRemote('https://github.com/ilyasturki/maintain')).toBe(
        'ilyasturki/maintain',
    )
    expect(parseRemote('ssh://git@github.com/o/n.git')).toBe('o/n')
    expect(parseRemote('/tmp/x/origin.git')).toBeNull()
})

test('add resolves the git root from a subdirectory, detects stacks and is a no-op the second time', async () => {
    const repo = makeRepo({
        files: {
            'package.json': '{}',
            'bun.lock': '',
            'flake.nix': '',
            'go.mod': 'module x',
            'sub/file.txt': 'x',
        },
        remote: true,
    })
    const db = openDb(':memory:')
    const ctx = realCtx()
    const first = await addApp(db, ctx, `${repo.path}/sub`)
    expect(first.created).toBe(true)
    expect(first.app).toMatchObject({
        id: 'work',
        path: realpathSync(repo.path),
        remote: null,
        defaultBranch: 'main',
        stacks: ['bun', 'nix', 'go'],
        tier: 'side',
        paused: false,
    })
    const second = await addApp(db, ctx, repo.path)
    expect(second.created).toBe(false)
    expect(listApps(db)).toHaveLength(1)
    repo.cleanup()
})

test('add refuses a path that is not in a git repository and one that does not exist', async () => {
    const home = makeHome()
    const db = openDb(':memory:')
    await expect(addApp(db, realCtx(), home.path)).rejects.toThrow(UserError)
    await expect(addApp(db, realCtx(), `${home.path}/missing`)).rejects.toThrow(
        /does not exist/,
    )
    home.cleanup()
})

test('two repos with the same folder name get distinct ids, and remove keeps the audit log', async () => {
    const a = makeRepo({ name: 'game' })
    const parent = join(mkdtempSync(join(tmpdir(), 'maintain-parent-')), 'Labs')
    const b = makeRepo({ name: 'game', parent })
    const db = openDb(':memory:')
    const ctx = realCtx()
    const first = await addApp(db, ctx, a.path)
    const second = await addApp(db, ctx, b.path)
    expect([first.app.id, second.app.id]).toEqual(['game', 'labs-game'])
    expect(findApp(db, 'LABS-Game')?.id).toBe('labs-game')
    removeApp(db, ctx, second.app)
    expect(listApps(db)).toHaveLength(1)
    expect(
        db
            .query(
                "SELECT COUNT(*) AS n FROM events WHERE app_id = 'labs-game'",
            )
            .get(),
    ).toEqual({ n: 2 })
    a.cleanup()
    b.cleanup()
})

test('the origin remote of a github repository is stored as owner/name', async () => {
    const repo = makeRepo()
    repo.git('remote', 'add', 'origin', 'git@github.com:someone/thing.git')
    const db = openDb(':memory:')
    const { app } = await addApp(db, realCtx(), repo.path)
    expect(app.remote).toBe('someone/thing')
    repo.cleanup()
})
