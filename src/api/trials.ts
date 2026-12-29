import { randomBytes } from 'node:crypto'
import type { Server } from 'bun'
import { type Attempt, listAttempts } from '../core/attempts.ts'
import { TransitionError, getFinding, type Finding } from '../core/finding.ts'
import { BRAND } from '../core/brand.ts'
import { requireApp } from '../core/registry.ts'
import { sameCookies } from '../core/settings.ts'
import type { ChangeState } from '../core/types.ts'
import { pageProven } from '../fix/reprove.ts'
import { sandboxActive } from '../fix/sandbox.ts'
import { settingsOf } from '../fix/settings.ts'
import { type Door, sweepTrial, tryOut } from '../fix/trial.ts'
import { tell } from './actions.ts'
import { madeOf, requireChange, shownState } from './change.ts'
import { fixEnv } from './now.ts'
import { type Line, type Passage, openLine, pass } from './passage.ts'
import { escaped, html } from './plain-page.ts'
import type { Trial } from './product.ts'
import type { QueryEnv } from './queries.ts'

const LASTS_MS = 30 * 60_000
const TICKET_MS = 60_000
const LOOK_AGAIN_MS = 1000

const REAL =
    'Nothing is kept on this side, but it is connected to the internet, and what it sends to another service is real.'
const HELD =
    'What you do in it is not kept. Its server has no network, because it holds the settings of your app. Its page is kept from sending elsewhere as far as a browser allows.'
const DRY = 'This is a dry run, so nothing was changed.'

type Current = {
    id: string
    appId: string
    made: string | null
    attempt: Attempt | undefined
    page: string
    state: 'starting' | 'open' | 'cannot'
    why: string | null
    name: string
    secret: string
    settings: Record<string, string>
    door: Door | null
    tickets: Map<string, number>
    controller: AbortController
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/
const LOCAL = '.localhost'
const TRIED_HERE = /^[\da-f]{32}\.localhost$/

const splitHost = (host: string): { name: string; port: string } => {
    const [, name = '', port = ''] = /^(.*?)(:\d+)?$/.exec(host) ?? []
    return { name: name.toLowerCase().replace(/\.$/, ''), port }
}

const isClosed = (settings: Current['settings']): boolean =>
    Object.keys(settings).length > 0

const kept = (settings: Current['settings']): string =>
    isClosed(settings) ? HELD : REAL

const isHere = (request: Request, server: Server<Line>): boolean =>
    /^(127\.|::1$|::ffff:127\.)/.test(server.requestIP(request)?.address ?? '')

// Says the same whether a trial of that name was ever open.
function ended(home: string | null): Response {
    const back =
        home ?
            `<p><a class="tap" href="${escaped(home)}">Back to ${BRAND}</a></p>`
        :   `<p>Go back to ${BRAND}.</p>`
    const page = html(
        `<h1>This trial has ended.</h1>${back}`,
        404,
        '',
        home ?? '/',
    )
    page.headers.set('x-robots-tag', 'noindex, nofollow')
    return page
}

export type Trials = ReturnType<typeof createTrials>

// `pattern` is where a hosted one serves them, null when only this computer can open them.
export function createTrials(
    env: QueryEnv,
    pattern: string | null,
    lastsMs = LASTS_MS,
) {
    let current: Current | null = null
    let last: Promise<void> = Promise.resolve()
    let openedFrom: string | null = null
    const suffix = pattern && splitHost(new URL(pattern).host).name.slice(1)
    if (!env.ctx.dry) sweepTrial(env.home)

    function originFor(request: Request, server: Server<Line>): string | null {
        const { name, port } = splitHost(request.headers.get('host') ?? '')
        if (LOOPBACK.test(name))
            return isHere(request, server) ? `http://*${LOCAL}${port}` : null
        return suffix && !sameCookies(name, suffix.slice(1)) ? pattern : null
    }

    const isCurrent = (one: Current): boolean => current === one

    function end(one: Current | null): void {
        if (!one) return
        one.controller.abort()
        if (!isCurrent(one)) return
        current = null
        tell(env, one.appId, 'No longer being tried')
    }

    const stillShown = (one: Current): boolean => {
        const finding = getFinding(env.db, one.id)
        return (
            finding !== null
            && shownState(env, finding) === 'ready'
            && madeOf(env.db, one.id) === one.made
        )
    }

    async function run(one: Current, before: Promise<void>) {
        await before
        const { signal } = one.controller
        const { attempt } = one
        if (signal.aborted) return
        let timer: ReturnType<typeof setTimeout> | undefined
        const why =
            attempt?.headSha && attempt.branch ?
                await tryOut(fixEnv(env), requireApp(env.db, one.appId), {
                    sha: attempt.headSha,
                    branch: attempt.branch,
                    page: one.page,
                    settings: one.settings,
                    signal,
                    opened(door) {
                        one.door = door
                        one.state = 'open'
                        timer = setTimeout(() => end(one), lastsMs)
                        tell(env, one.appId, 'Open to be tried')
                    },
                })
            :   'The copy that holds this change is gone.'
        clearTimeout(timer)
        if (why !== null) fail(one, why)
    }

    function fail(one: Current, why: string): void {
        if (!isCurrent(one)) return
        one.controller.abort()
        one.door = null
        one.state = 'cannot'
        one.why = why
        tell(env, one.appId, 'It could not be tried')
    }

    const watch = setInterval(() => {
        try {
            if (current && !stillShown(current)) end(current)
        } catch (error) {
            env.ctx.log('error', `trial: ${String(error)}`)
        }
    }, LOOK_AGAIN_MS)

    function start(id: string): Current {
        const finding = requireChange(env.db, id)
        if (shownState(env, finding) !== 'ready')
            throw new TransitionError('This change is not waiting for your yes')
        const made = madeOf(env.db, id)
        if (current?.id === id && current.made === made)
            if (current.state !== 'cannot') return current
        end(current)
        const attempt = listAttempts(env.db, id).findLast(
            ({ headSha }) => headSha === made,
        )
        const one: Current = {
            id,
            appId: finding.appId,
            made,
            attempt,
            page: pageProven(attempt?.proofs ?? []),
            state: 'starting',
            why: null,
            name: randomBytes(16).toString('hex'),
            secret: randomBytes(32).toString('hex'),
            settings: settingsOf(env.home, finding.appId),
            door: null,
            tickets: new Map(),
            controller: new AbortController(),
        }
        current = one
        last = run(one, last).catch((error: unknown) => {
            env.ctx.log('error', `trial: ${String(error)}`)
            fail(one, 'It could not be started.')
        })
        tell(env, one.appId, 'Starting, to be tried')
        return one
    }

    async function shown(
        { trialAt }: QueryEnv,
        finding: Finding,
        state: ChangeState,
    ): Promise<Trial | null> {
        if (state !== 'ready' || !trialAt) return null
        if (!env.ctx.dry && !(await sandboxActive(fixEnv(env)))) return null
        if (current?.id !== finding.id || !stillShown(current))
            return { state: 'can', url: null, why: null }
        return {
            state: current.state,
            url:
                current.state === 'open' ?
                    `/try/${encodeURIComponent(finding.id)}`
                :   null,
            why: current.why ?? kept(current.settings),
        }
    }

    async function entrance(
        asked: QueryEnv,
        request: Request,
        id: string,
    ): Promise<Response> {
        const finding = requireChange(env.db, id)
        const here = `/try/${encodeURIComponent(id)}`
        const back = `<p><a class="tap" href="/#/changes/${encodeURIComponent(id)}">Back to the change</a></p>`
        const button = (label: string) =>
            `<form method="post" action="${here}"><button class="btn main" type="submit">${label}</button></form>`
        const say = (title: string, said: string, more = '', status = 200) =>
            html(
                `<h1>${title}</h1><p role="status">${escaped(said)}</p>${more}${back}`,
                status,
            )
        const state = shownState(env, finding)
        const trial = await shown(asked, finding, state)
        if (!trial)
            return say(
                'It cannot be tried now.',
                state === 'ready' ?
                    'It cannot be opened from this address.'
                :   'This change is not waiting for your yes.',
                '',
                409,
            )
        const { protocol } = new URL(asked.trialAt?.replace('*', 'x') ?? '')
        openedFrom = `${protocol}//${request.headers.get('host')}/`
        if (request.method === 'POST') {
            if (env.ctx.dry) return say('Nothing was started.', DRY, '', 403)
            start(id)
        }
        const one = current?.id === id ? current : null
        if (!one)
            return say(
                'It is not open.',
                `${kept(settingsOf(env.home, finding.appId))} It stops by itself after 30 minutes.`,
                button('Try it'),
            )
        if (one.state === 'cannot')
            return say(
                'It cannot be opened.',
                one.why ?? '',
                button('Try it again'),
            )
        if (one.state === 'open' && request.method === 'GET') {
            const ticket = randomBytes(32).toString('hex')
            one.tickets.set(ticket, Date.now() + TICKET_MS)
            return new Response(null, {
                status: 303,
                headers: {
                    location: `${asked.trialAt?.replace('*', one.name)}/.maintain/${ticket}`,
                    'cache-control': 'no-store',
                },
            })
        }
        const name = requireApp(env.db, one.appId).name
        return html(
            `<h1>Starting ${escaped(name)}…</h1><p role="status">It opens here with the change in it. It can take a few minutes the first time.</p><p>${kept(one.settings)} It stops by itself after 30 minutes.</p>${back}`,
            200,
            `<meta http-equiv="refresh" content="2;url=${here}">`,
        )
    }

    function withTicket(one: Current, ticket: string, secure: boolean) {
        const until = one.tickets.get(ticket)
        one.tickets.delete(ticket)
        if (!until || until < Date.now()) return null
        return new Response(null, {
            status: 303,
            headers: {
                location: one.page,
                'set-cookie': `trial_${one.name}=${one.secret}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
                'cache-control': 'no-store',
                'referrer-policy': 'no-referrer',
                'x-robots-tag': 'noindex, nofollow',
            },
        })
    }

    // Null when the address is not one of a trial; undefined once a socket took over.
    async function answer(
        request: Request,
        server: Server<Line>,
    ): Promise<Response | null | undefined> {
        const { name, port } = splitHost(request.headers.get('host') ?? '')
        const local = TRIED_HERE.test(name)
        if (!local && !(suffix && `.${name}`.endsWith(suffix))) return null
        const { pathname } = new URL(request.url)
        const here = local && isHere(request, server)
        // Its own stylesheet is left to the server.
        const over = (): Response | null =>
            pathname.startsWith('/look/') ? null : (
                ended(openedFrom ?? (here ? `http://localhost${port}/` : null))
            )
        if (local && !here) return over()
        const one = current
        if (!one?.door || name !== one.name + (local ? LOCAL : suffix))
            return over()
        const ticket = /^\/\.maintain\/([\da-f]{64})$/.exec(pathname)?.[1]
        if (ticket)
            return (
                (request.method === 'GET' && withTicket(one, ticket, !local))
                || over()
            )
        const cookie = `trial_${one.name}`
        const holds = (request.headers.get('cookie') ?? '')
            .split(/;\s*/)
            .includes(`${cookie}=${one.secret}`)
        if (!holds) return over()
        const passage: Passage = {
            fetch: env.ctx.fetch,
            door: one.door,
            origin:
                local ?
                    `http://${name}${port}`
                :   (pattern as string).replace('*', one.name),
            cookie,
            closed: isClosed(one.settings),
            signal: one.controller.signal,
        }
        if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
            if (request.headers.get('origin') !== passage.origin) return over()
            const line = await openLine(request, passage)
            if (!line) return new Response('It did not answer', { status: 502 })
            const { protocol } = line.app
            const taken = server.upgrade(request, {
                data: line,
                ...(protocol ?
                    { headers: { 'sec-websocket-protocol': protocol } }
                :   {}),
            })
            if (taken) return undefined
            line.app.close()
            return over()
        }
        server.timeout(request, 0)
        return (
            (await pass(request, passage))
            ?? new Response('The app did not answer. Try again in a moment.', {
                status: 502,
                headers: { 'cache-control': 'no-store' },
            })
        )
    }

    return {
        originFor,
        shown,
        entrance,
        answer,
        stop(id: string) {
            requireChange(env.db, id)
            if (current?.id === id) end(current)
        },
        async close() {
            clearInterval(watch)
            current?.controller.abort()
            current = null
            await last
        },
    }
}
