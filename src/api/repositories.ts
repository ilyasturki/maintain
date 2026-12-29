import type { Db } from '../core/db.ts'
import { readGithubApp } from '../core/github-app.ts'
import { listApps } from '../core/registry.ts'
import type { Repositories, Repository } from './product.ts'
import type { QueryEnv } from './queries.ts'

const PAGE = 100
const PAGES = 5
const FRESH_MS = 60_000

type Listed = Omit<Repository, 'projectId'>
type Read = Pick<Repositories, 'connected' | 'problem'> & { list: Listed[] }

type Raw = {
    full_name: string
    name: string
    description: string | null
    private: boolean
    pushed_at: string | null
    homepage: string | null
}

const cache = new WeakMap<Db, { at: number; read: Promise<Read> }>()

export const forgetRepositories = (db: Db): void => void cache.delete(db)

const problem = (sentence: string, command: string | null): Read => ({
    connected: false,
    problem: { sentence, command },
    list: [],
})

// A GitHub App's token may not ask for "my" list, only for what it was installed on.
async function pages(env: QueryEnv, installed: boolean): Promise<Read> {
    const list: Listed[] = []
    for (let page = 1; page <= PAGES; page++) {
        const path =
            installed ?
                `installation/repositories?per_page=${PAGE}&page=${page}`
            :   `user/repos?sort=pushed&per_page=${PAGE}&page=${page}`
        const result = await env.ctx.exec('gh', ['api', path], {
            timeoutMs: 30_000,
        })
        if (result.missing)
            return problem(
                env.hosted ?
                    'GitHub is not connected'
                :   'The GitHub command line tool is not installed here. Paste the address of your app instead',
                null,
            )
        if (result.code !== 0) {
            if (
                !installed
                && /not accessible by integration/i.test(result.stderr)
            )
                return pages(env, true)
            env.ctx.log('warn', `GitHub list: ${result.stderr.trim()}`)
            return (
                /gh auth login|not logged in|HTTP 401/i.test(result.stderr) ?
                    env.hosted || (await readGithubApp(env.ctx, env.home)) ?
                        problem('GitHub is not connected', null)
                    :   problem(
                            'GitHub is not connected on this computer',
                            'gh auth login',
                        )
                :   problem(
                        'GitHub did not answer. Try again in a moment',
                        null,
                    )
            )
        }
        const body = JSON.parse(result.stdout) as
            Raw[] | { repositories: Raw[] }
        const found = Array.isArray(body) ? body : body.repositories
        list.push(
            ...found.map((repo) => ({
                address: repo.full_name,
                name: repo.name,
                description: repo.description,
                private: repo.private,
                pushedAt: repo.pushed_at,
                url: repo.homepage || null,
            })),
        )
        if (found.length < PAGE) break
    }
    return {
        connected: true,
        problem: null,
        list: list.toSorted((a, b) =>
            (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''),
        ),
    }
}

export async function repositoriesOf(
    env: QueryEnv,
    search: string,
): Promise<Repositories> {
    const now = env.ctx.now().getTime()
    let entry = cache.get(env.db)
    if (!entry || now - entry.at > FRESH_MS) {
        entry = {
            at: now,
            read:
                env.ctx.dry ?
                    Promise.resolve(
                        problem(
                            'A dry run does not ask GitHub for your apps',
                            null,
                        ),
                    )
                :   pages(env, false),
        }
        cache.set(env.db, entry)
    }
    const { connected, problem: said, list } = await entry.read
    if (!connected) cache.delete(env.db)
    const words = search.toLowerCase().split(/\s+/).filter(Boolean)
    const apps = listApps(env.db)
    return {
        connected,
        problem: said,
        repositories: list
            .filter((repo) => {
                const text =
                    `${repo.address} ${repo.description ?? ''}`.toLowerCase()
                return words.every((word) => text.includes(word))
            })
            .map((repo) => ({
                ...repo,
                projectId:
                    apps.find((app) => app.remote === repo.address)?.id ?? null,
            })),
    }
}
