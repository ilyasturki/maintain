import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import type { QueryEnv } from '../src/api/queries.ts'
import { repositoriesOf } from '../src/api/repositories.ts'
import { openDb } from '../src/core/db.ts'
import { type FakeCtxOptions, fakeCtx } from './kit.ts'

const recorded = (name: string): string =>
    readFileSync(join(import.meta.dirname, 'fixtures/gh', name), 'utf8')

const LIST = 'gh api user/repos?sort=pushed&per_page=100&page=1'

const env = (exec: FakeCtxOptions['exec'], hosted = false): QueryEnv =>
    ({
        db: openDb(':memory:'),
        ctx: fakeCtx({ exec }),
        home: '/home',
        hosted,
    }) as unknown as QueryEnv

test('the list is what GitHub answers, most recent first, searchable', async () => {
    const listed = env({ [LIST]: { stdout: recorded('repos.json') } })
    const all = await repositoriesOf(listed, '')
    expect(all.connected).toBe(true)
    expect(all.repositories.length).toBe(3)
    const dates = all.repositories.map((repo) => repo.pushedAt as string)
    expect(dates).toEqual(dates.toSorted().toReversed())
    const found = await repositoriesOf(listed, 'spoon knife')
    expect(found.repositories.map((repo) => repo.address)).toEqual([
        'octocat/Spoon-Knife',
    ])
})

test('a signed-out gh says how to sign in', async () => {
    const answer = await repositoriesOf(
        env({ [LIST]: { code: 4, stderr: recorded('signed-out.txt') } }),
        '',
    )
    expect(answer).toMatchObject({
        connected: false,
        problem: { command: 'gh auth login' },
        repositories: [],
    })
})

test('hosted, GitHub not being connected names neither a computer nor a program', async () => {
    for (const said of [
        { code: 4, stderr: recorded('signed-out.txt') },
        { code: 127, missing: 'gh' },
    ])
        expect(
            (await repositoriesOf(env({ [LIST]: said }, true), '')).problem,
        ).toEqual({ sentence: 'GitHub is not connected', command: null })
})
