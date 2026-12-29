import { statSync } from 'node:fs'
import { join } from 'node:path'
import { BRAND } from '../core/brand.ts'
import { DryRefusal, UsageError, UserError } from '../core/errors.ts'
import { TransitionError } from '../core/finding.ts'
import {
    type Body,
    CHANGE_ACTIONS,
    PROJECT_ACTIONS,
    actOnChange,
    actOnProject,
    actTogether,
    pauseAll,
    removeProject,
    setDaily,
    setStop,
} from './actions.ts'
import { enginesOf, pickEngine } from './ai.ts'
import { changeOf, requireChange, runOf } from './change.ts'
import { connect, githubOf } from './github.ts'
import { homeOf, projectOf } from './home.ts'
import { exportData, idleOf } from './host.ts'
import { liveResponse } from './live.ts'
import type { QueryEnv } from './queries.ts'
import { isPlain } from './sentences.ts'
import { repositoriesOf } from './repositories.ts'
import { say, startSaid } from './say.ts'
import { addProject, chooseApp, setupOf, startSetup } from './setup.ts'
import {
    codeOf,
    giveKey,
    lookAtWay,
    startWay,
    leaveWay,
    signOut,
    stopWay,
    waysIn,
} from './ways-in.ts'
import { CLOCK_HEADER, readClock } from './when.ts'
import { keepDevice, setAddress, setMorning, tellingOf } from './tell.ts'

const json = (body: unknown, status = 200): Response =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

const PICTURE = /^[\w-]+\.(png|jpg|webp)$/
const PICTURE_TYPE: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
}

function picture(env: QueryEnv, name: string): Response {
    const extension = PICTURE.exec(name)?.[1]
    const path = join(env.home, 'pictures', name)
    if (!extension || !statSync(path, { throwIfNoEntry: false })?.isFile())
        throw new UserError('This picture does not exist')
    return new Response(Bun.file(path), {
        headers: {
            'content-type': PICTURE_TYPE[extension] as string,
            'cache-control': 'private, max-age=86400',
        },
    })
}

async function bodyOf(request: Request): Promise<Body> {
    const text = await request.text()
    if (!text) return {}
    try {
        const parsed: unknown = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            return parsed as Body
    } catch {}
    throw new UsageError('This request could not be read')
}

const archive = (bytes: Uint8Array): Response =>
    new Response(bytes as BodyInit, {
        headers: {
            'content-type': 'application/gzip',
            'content-disposition': `attachment; filename="${BRAND}-export.tar.gz"`,
            'cache-control': 'no-store',
        },
    })

function erase(env: QueryEnv, body: Body): { deleted: true } {
    if (body.confirm !== 'delete everything')
        throw new UsageError('Confirm by sending the words "delete everything"')
    if (!env.erase)
        throw new TransitionError('This cannot be deleted from here')
    env.erase()
    return { deleted: true }
}

type Asked = {
    env: QueryEnv
    request: Request
    url: URL
    id: string
    run: string
    body: Body
}

// `path` holds `:id` and `:run` where an address names something.
export type Route = {
    method: 'GET' | 'POST'
    path: string
    answer(asked: Asked): unknown
}

const reads = (path: string, answer: Route['answer']): Route => ({
    method: 'GET',
    path,
    answer,
})
const changes = (path: string, answer: Route['answer']): Route => ({
    method: 'POST',
    path,
    answer,
})

// Every address of the product. What changes something is a POST, which a dry run refuses whole.
export const ROUTES: readonly Route[] = [
    reads('home', ({ env }) => homeOf(env)),
    reads('setup', ({ env, url }) => setupOf(env, url.searchParams)),
    reads('live', ({ env, request, url }) => liveResponse(env, request, url)),
    reads('ai', ({ env }) => enginesOf(env)),
    reads('repositories', ({ env, url }) =>
        repositoriesOf(env, url.searchParams.get('q') ?? ''),
    ),
    reads('github', ({ env, url }) =>
        githubOf(env, url.searchParams.get('repository')),
    ),
    changes('github/connect', ({ env }) => connect(env)),
    reads('ways-in', ({ env }) => waysIn(env)),
    reads('ways-in/:id', ({ env, id }) => lookAtWay(env, id)),
    changes('ways-in/start', ({ env, body }) => startWay(env, body)),
    changes('ways-in/key', ({ env, body }) => giveKey(env, body)),
    changes('ways-in/:id/code', ({ env, id, body }) => codeOf(env, id, body)),
    changes('ways-in/sign-out', ({ env, body }) => signOut(env, body)),
    changes('ways-in/:id/leave', ({ env, id }) => leaveWay(env, id)),
    changes('ways-in/:id/stop', ({ env, id }) => stopWay(env, id)),
    reads('idle', ({ env }) => idleOf(env)),
    reads('push', ({ env }) => tellingOf(env)),
    changes('push', ({ env, request, body }) => keepDevice(env, request, body)),
    changes('summary', ({ env, body }) => setMorning(env, body)),
    changes('mail', ({ env, request, body }) => setAddress(env, request, body)),
    reads('export', async ({ env }) => archive(await exportData(env))),
    reads('projects/:id', ({ env, id }) => projectOf(env, id)),
    reads('changes/:id', ({ env, id }) => changeOf(env, id)),
    reads('pictures/:id', ({ env, id }) => picture(env, id)),
    reads('changes/:id/live', ({ env, request, url, id }) => {
        requireChange(env.db, id)
        return liveResponse(env, request, url, id)
    }),
    reads('changes/:id/runs/:run', ({ env, id, run }) => runOf(env, id, run)),
    changes('work', ({ env }) => {
        env.runner?.workNow?.()
        return idleOf(env)
    }),
    changes('together', ({ env, body }) => actTogether(env, body)),
    changes('delete', ({ env, body }) => erase(env, body)),
    changes('projects/add', ({ env, body }) => addProject(env, body)),
    changes('setup/choose', ({ env, body }) => chooseApp(env, body)),
    changes('setup/start', ({ env, body }) => startSetup(env, body)),
    changes('home/pause', ({ env }) => pauseAll(env, true)),
    changes('home/resume', ({ env }) => pauseAll(env, false)),
    changes('ai/stop', ({ env, body }) => setStop(env, body)),
    changes('ai/daily', ({ env, body }) => setDaily(env, body)),
    changes('ai/engine', ({ env, body }) => pickEngine(env, body)),
    changes('projects/:id/remove', ({ env, id }) => removeProject(env, id)),
    changes('projects/:id/say', ({ env, id, body }) => say(env, id, body)),
    changes('projects/:id/say/start', ({ env, id, body }) =>
        startSaid(env, id, body),
    ),
    ...PROJECT_ACTIONS.map((action) =>
        changes(`projects/:id/${action}`, ({ env, id, body }) =>
            actOnProject(env, id, action, body),
        ),
    ),
    changes('changes/:id/try/stop', ({ env, id }) => {
        env.trials?.stop(id)
        return changeOf(env, id)
    }),
    ...CHANGE_ACTIONS.map((action) =>
        changes(`changes/:id/${action}`, ({ env, id, body }) =>
            actOnChange(env, id, action, body),
        ),
    ),
]

const HEADS = new Set(ROUTES.map(({ path }) => path.split('/')[0]))

function matched(
    method: string,
    parts: string[],
): { route: Route; names: Record<string, string> } | null {
    for (const route of ROUTES) {
        const wanted = route.path.split('/')
        if (route.method !== method || wanted.length !== parts.length) continue
        const names: Record<string, string> = {}
        const fits = wanted.every((want, at) => {
            const part = parts[at] as string
            if (!want.startsWith(':')) return want === part
            names[want.slice(1)] = part
            return part !== ''
        })
        if (fits) return { route, names }
    }
    return null
}

const DRY = 'This is a dry run, so nothing was changed'

// Resolves to null when the address is not one of the product's.
export async function productApi(
    asked: QueryEnv,
    request: Request,
    url: URL,
    parts: string[],
): Promise<Response | null> {
    if (!HEADS.has(parts[0] ?? '')) return null
    const env = {
        ...asked,
        clock: readClock(request.headers.get(CLOCK_HEADER)),
    }
    try {
        const found = matched(request.method, parts.map(decodeURIComponent))
        if (!found) return json({ error: 'There is nothing here' }, 404)
        const { route, names } = found
        if (env.ctx.dry && route.method !== 'GET')
            return json({ error: DRY }, 403)
        const answer = await route.answer({
            env,
            request,
            url,
            id: names.id ?? '',
            run: names.run ?? '',
            body: route.method === 'GET' ? {} : await bodyOf(request),
        })
        return answer instanceof Response ? answer : json(answer)
    } catch (error) {
        if (error instanceof URIError)
            return json({ error: 'There is nothing here' }, 404)
        if (error instanceof DryRefusal) return json({ error: DRY }, 403)
        const status =
            error instanceof TransitionError ? 409
            : error instanceof UsageError ? 400
            : error instanceof UserError ? 404
            : 500
        const said = error instanceof Error ? error.message : String(error)
        if (status !== 500 && isPlain(said))
            return json({ error: said }, status)
        env.ctx.log('error', `${url.pathname}: ${said}`)
        return json(
            {
                error:
                    status === 500 ?
                        'Something went wrong. Try again in a moment'
                    :   'This changed in the meantime. Reload the page and try again',
            },
            status,
        )
    }
}
