import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { actOnProject } from '../src/api/actions.ts'
import { projectOf } from '../src/api/home.ts'
import { getChange } from '../src/core/changes.ts'
import { listApps } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { attemptFix } from '../src/fix/index.ts'
import { type World, makeWorld, noLicense, staleVersion } from './fixkit.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

// A change is online, and the folder of this computer does not have it.
async function behind(before: (w: World) => void = () => {}) {
    const w = (world = await makeWorld({
        ownerCheckedOut: true,
        detectors: [staleVersion(), noLicense],
    }))
    before(w)
    await scan(w.db, w.ctx, listApps(w.db), {
        detectors: w.detectors,
        home: w.env.home,
    })
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    const api = { ...w.env, version: '1' }
    const appId = listApps(w.db)[0]!.id
    return {
        w,
        id,
        folder: async () => (await projectOf(api, appId)).folder,
        bring: () => actOnProject(api, appId, 'folder', {}),
        version: () => readFileSync(join(w.repo.path, 'VERSION'), 'utf8'),
    }
}

const LACKS = 'The folder on this computer does not have the latest changes'

test('a folder that is simply behind gets what is online when asked, and only then', async () => {
    const { w, id, folder, bring, version } = await behind()
    w.repo.write('ideas.txt', 'mine\n')
    expect(await folder()).toEqual({ sentence: `${LACKS} yet.`, words: null })
    expect(version()).toBe('1.0.0\n')

    await bring()
    expect(version()).toBe('1.0.1\n')
    expect(w.repo.git('status', '--porcelain')).toBe('?? ideas.txt')
    expect(w.repo.git('rev-parse', 'HEAD')).toBe(
        w.repo.git('rev-parse', 'origin/main'),
    )
    expect(await folder()).toBeNull()
    expect(getChange(w.db, id).deliveryNote).toBeNull()
})

test('hooks of the folder are not run when it is brought up to date', async () => {
    const { w, bring, version } = await behind()
    const ran = join(w.repo.path, 'ran')
    for (const hook of ['post-merge', 'post-checkout'])
        w.repo.write(`.git/hooks/${hook}`, `#!/bin/sh\ntouch '${ran}'\n`)
    w.repo.git('config', 'core.fileMode', 'true')
    Bun.spawnSync(['chmod', '-R', '+x', join(w.repo.path, '.git/hooks')])
    await bring()
    expect(version()).toBe('1.0.1\n')
    expect(existsSync(ran)).toBe(false)
})

const HELD: [string, RegExp, (w: World) => void][] = [
    [
        'files being changed',
        /could lose work/,
        (w) => w.repo.write('README.md', 'half written\n'),
    ],
    [
        'another version open',
        /open on another version/,
        (w) => void w.repo.git('checkout', '-q', '-b', 'try'),
    ],
    [
        'work of its own',
        /work of its own that is not online/,
        (w) => void w.repo.commit('feat: mine', { 'mine.txt': 'mine\n' }),
    ],
    [
        'files kept by a program',
        /only your own tools handle/,
        (w) => void w.repo.git('config', 'filter.lfs.smudge', 'false'),
    ],
]
test.each(HELD)(
    'a folder with %s is left alone, with words for the AI',
    async (_, why, hold) => {
        const { w, folder, bring, version } = await behind()
        hold(w)
        const seen = await folder()
        expect(seen?.sentence).toStartWith(`${LACKS}. `)
        expect(seen?.sentence).toMatch(why)
        expect(seen?.words).toContain('up to date with main on origin')
        const state = () => [
            w.repo.git('rev-parse', 'HEAD'),
            w.repo.git('status', '--porcelain'),
            version(),
        ]
        const before = state()
        expect(bring()).rejects.toThrow('The folder was left as it was')
        expect(state()).toEqual(before)
    },
)

test('a file never saved that would be replaced is kept', async () => {
    const { w, folder, bring } = await behind()
    const app = listApps(w.db)[0]!
    w.repo.git('fetch', '-q', 'origin')
    w.repo.git('checkout', '-q', '--detach', 'origin/main')
    w.repo.commit('feat: notes', { 'notes.txt': 'theirs\n' })
    w.repo.git('push', '-q', 'origin', 'HEAD:main')
    w.repo.git('checkout', '-q', app.defaultBranch)
    w.repo.write('notes.txt', 'mine\n')
    await expect(bring()).rejects.toThrow('never saved would be replaced')
    expect((await folder())?.sentence).toContain('would be replaced')
    expect(readFileSync(join(w.repo.path, 'notes.txt'), 'utf8')).toBe('mine\n')
})

test('with no place online, what was kept beside the folder is added to it', async () => {
    const { folder, bring, version } = await behind((w) =>
        w.repo.git('remote', 'remove', 'origin'),
    )
    expect(await folder()).toEqual({ sentence: `${LACKS} yet.`, words: null })
    expect(version()).toBe('1.0.0\n')
    await bring()
    expect(version()).toBe('1.0.1\n')
    expect(await folder()).toBeNull()
})
