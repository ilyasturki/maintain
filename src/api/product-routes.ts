import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { agentRunsOf } from '../agent/record.ts'
import { BRAND } from '../core/brand.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { TransitionError } from '../core/finding.ts'
import {
    type Body,
    actOnChange,
    actOnProject,
    actTogether,
    pauseAll,
    removeProject,
    setDaily,
    setStop,
} from './actions.ts'
import { enginesOf, pickEngine } from './ai.ts'
import { changeOf, requireChange } from './change.ts'
import { homeOf, projectOf } from './home.ts'
import { exportData, idleOf } from './host.ts'
import { liveResponse } from './live.ts'
import type { QueryEnv } from './queries.ts'
import { isPlain } from './sentences.ts'
import { repositoriesOf } from './repositories.ts'
import { addProject, chooseApp, setupOf, startSetup } from './setup.ts'
import { CLOCK_HEADER, readClock } from './when.ts'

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

function rawRun(env: QueryEnv, id: string, run: string): Response {
    requireChange(env.db, id)
    const found = agentRunsOf(env.db, id).find((row) => String(row.id) === run)
    if (!found?.rawPath || !existsSync(found.rawPath))
        throw new UserError('This record no longer exists')
    return new Response(Bun.file(found.rawPath), {
        headers: {
            'content-type': 'text/plain; charset=utf-8',
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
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

async function get(
    env: QueryEnv,
    request: Request,
    url: URL,
    [head, id, last, run]: string[],
    length: number,
): Promise<Response | null> {
    if (length === 1) {
        if (head === 'home') return json(await homeOf(env))
        if (head === 'setup') return json(await setupOf(env, url.searchParams))
        if (head === 'live') return liveResponse(env, request, url)
        if (head === 'ai') return json(await enginesOf(env))
        if (head === 'repositories')
            return json(
                await repositoriesOf(env, url.searchParams.get('q') ?? ''),
            )
        if (head === 'idle') return json(await idleOf(env))
        if (head === 'export')
            return new Response((await exportData(env)) as BodyInit, {
                headers: {
                    'content-type': 'application/gzip',
                    'content-disposition': `attachment; filename="${BRAND}-export.tar.gz"`,
                    'cache-control': 'no-store',
                },
            })
    }
    if (length === 2 && id) {
        if (head === 'projects') return json(await projectOf(env, id))
        if (head === 'changes') return json(await changeOf(env, id))
        if (head === 'pictures') return picture(env, id)
    }
    if (length === 3 && head === 'changes' && id && last === 'live') {
        requireChange(env.db, id)
        return liveResponse(env, request, url, id)
    }
    if (length === 4 && head === 'changes' && id && last === 'runs' && run)
        return rawRun(env, id, run)
    return null
}

async function post(
    env: QueryEnv,
    request: Request,
    [head, id, action]: string[],
    length: number,
): Promise<Response | null> {
    const body = await bodyOf(request)
    let answer: unknown = null
    if (length === 1) {
        if (head === 'work') {
            env.runner?.workNow?.()
            answer = await idleOf(env)
        } else if (head === 'together') answer = actTogether(env, body)
        else if (head === 'delete') answer = erase(env, body)
    } else if (length === 2) {
        if (head === 'projects' && id === 'add')
            answer = await addProject(env, body)
        else if (head === 'setup' && id === 'choose')
            answer = await chooseApp(env, body)
        else if (head === 'setup' && id === 'start')
            answer = await startSetup(env, body)
        else if (head === 'home' && (id === 'pause' || id === 'resume'))
            answer = await pauseAll(env, id === 'pause')
        else if (head === 'ai' && id === 'stop')
            answer = await setStop(env, body)
        else if (head === 'ai' && id === 'daily')
            answer = await setDaily(env, body)
        else if (head === 'ai' && id === 'engine')
            answer = await pickEngine(env, body)
    } else if (length === 3 && id && action) {
        if (head === 'projects' && action === 'remove')
            answer = await removeProject(env, id)
        else if (head === 'projects')
            answer = await actOnProject(env, id, action, body)
        else if (head === 'changes')
            answer = await actOnChange(env, id, action, body)
    }
    return answer ? json(answer) : null
}

function erase(env: QueryEnv, body: Body): { deleted: true } {
    if (body.confirm !== 'delete everything')
        throw new UsageError('Confirm by sending the words "delete everything"')
    if (!env.erase)
        throw new TransitionError('This cannot be deleted from here')
    env.erase()
    return { deleted: true }
}

const HEADS = new Set([
    'home',
    'projects',
    'changes',
    'setup',
    'live',
    'ai',
    'pictures',
    'repositories',
    'idle',
    'export',
    'work',
    'delete',
    'together',
])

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
        const decoded = parts.map(decodeURIComponent)
        const response =
            request.method === 'GET' ?
                await get(env, request, url, decoded, parts.length)
            : request.method === 'POST' ?
                await post(env, request, decoded, parts.length)
            :   null
        return response ?? json({ error: 'There is nothing here' }, 404)
    } catch (error) {
        if (error instanceof URIError)
            return json({ error: 'There is nothing here' }, 404)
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
