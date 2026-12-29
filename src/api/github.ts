import {
    createHash,
    createHmac,
    randomBytes,
    timingSafeEqual,
} from 'node:crypto'
import { BRAND } from '../core/brand.ts'
import { parseAddress } from '../core/copies.ts'
import { UsageError } from '../core/errors.ts'
import { TransitionError } from '../core/finding.ts'
import {
    type GithubApp,
    askGithub,
    readGithubApp,
    userToken,
    writeGithubApp,
} from '../core/github-app.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { askLooks, setToldOf } from '../daemon/woken.ts'
import { githubRepo } from '../detectors/ci/gh.ts'
import { checkAgain } from '../fix/starts.ts'
import { escaped, html } from './plain-page.ts'
import type { GitHub } from './product.ts'
import type { QueryEnv } from './queries.ts'
import { forgetRepositories, repositoriesOf } from './repositories.ts'

// Kept in the database: the machine may sleep while the person is on GitHub.
const STATES = 'github_states'
const STATE_MS = 3600_000
const MOST_STATES = 20
const OUTCOME = 'github_outcome'
const MOST_BYTES = 5 * 1024 * 1024
const SEEN = 'github_deliveries'
const MOST_SEEN = 200

type Purpose = 'create' | 'install' | 'prove'
type State = {
    hash: string
    purpose: Purpose
    until: number
    public?: boolean
    installation?: number
}

const hashOf = (text: string): string =>
    createHash('sha256').update(text).digest('hex')

function statesOf(env: QueryEnv): State[] {
    const now = env.ctx.now().getTime()
    const kept = JSON.parse(getMeta(env.db, STATES) ?? '[]') as State[]
    return kept.filter(({ until }) => until > now)
}

function newState(
    env: QueryEnv,
    purpose: Purpose,
    kept: Pick<State, 'public' | 'installation'> = {},
): string {
    const state = randomBytes(24).toString('hex')
    const until = env.ctx.now().getTime() + STATE_MS
    const states = [
        ...statesOf(env),
        { hash: hashOf(state), purpose, until, ...kept },
    ].slice(-MOST_STATES)
    setMeta(env.db, STATES, JSON.stringify(states))
    return state
}

function useState(env: QueryEnv, url: URL, purpose: Purpose): State | null {
    const hash = hashOf(url.searchParams.get('state') ?? '')
    const states = statesOf(env)
    const used = states.find(
        (kept) => kept.hash === hash && kept.purpose === purpose,
    )
    if (!used) return null
    const left = states.filter((kept) => kept !== used)
    setMeta(env.db, STATES, JSON.stringify(left))
    return used
}

type Installation = {
    id: number
    account: { login: string } | null
    html_url: string
    suspended_at: string | null
}

const installUrl = (env: QueryEnv, app: GithubApp): string =>
    `https://github.com/apps/${app.slug}/installations/new?state=${newState(env, 'install')}`

function settle(env: QueryEnv, app: GithubApp, found: Installation): void {
    writeGithubApp(env.home, {
        ...app,
        installationId: found.id,
        account: found.account?.login ?? null,
    })
    setMeta(env.db, OUTCOME, null)
    setToldOf(env.db, null)
    forgetRepositories(env.db)
    lookAt(
        env,
        listApps(env.db).flatMap(({ remote }) => remote ?? []),
    )
}

function lookAt(env: QueryEnv, repositories: string[]): void {
    for (const id of askLooks(env.db, repositories, env.ctx.now())) {
        // What moved may no longer start: seen now, not at the next hourly check.
        checkAgain(env.db, id)
        env.runner?.nudge(id)
    }
}

// Made before a public App kept what its sign-in takes.
const tooOld = (app: GithubApp | null): boolean =>
    app !== null && app.public && !app.clientId

const SET_UP_AGAIN = `${BRAND} was set up on GitHub by an older version. The person who runs it has to set it up again`

async function isCovered(
    env: QueryEnv,
    app: GithubApp,
    repository: string,
): Promise<boolean> {
    const answer = await askGithub(
        env.ctx,
        app,
        `repos/${repository}/installation`,
    )
    if (!answer) return true
    return (
        answer.status === 200
        && (answer.body as Installation).id === app.installationId
    )
}

const signInOf = async (env: QueryEnv) =>
    (await env.ctx.signIn?.())?.by ?? 'computer'

export async function mustBeCovered(
    env: QueryEnv,
    address: string,
): Promise<void> {
    const { github } = parseAddress(address)
    if (!github || (await signInOf(env)) !== 'app') return
    const app = (await readGithubApp(env.ctx, env.home)) as GithubApp
    if (!(await isCovered(env, app, github)))
        throw new UsageError(
            `GitHub does not let ${BRAND} see this app yet. Choose it on GitHub, then try again`,
        )
}

export async function githubOf(
    env: QueryEnv,
    asked: string | null,
): Promise<GitHub> {
    const through = await signInOf(env)
    const app = await readGithubApp(env.ctx, env.home)
    const answer = {
        through,
        canConnect: app !== null && through !== 'token' && !tooOld(app),
        account: null,
        manage: null,
        uncovered: [],
    }
    if (!app || through !== 'app') {
        const { connected: open, problem } = await repositoriesOf(env, '')
        const outcome = getMeta(env.db, OUTCOME) as 'refused' | 'waiting' | null
        if (open) return { ...answer, state: 'connected', sentence: null }
        return {
            ...answer,
            state: outcome ?? 'none',
            sentence:
                tooOld(app) ? SET_UP_AGAIN
                : outcome === 'refused' ?
                    'GitHub was not connected. Nothing was changed'
                : outcome === 'waiting' ?
                    'Someone who runs this account on GitHub has to say yes. Connect again once they have'
                :   (problem?.sentence ?? null),
        }
    }
    const mine = { ...answer, account: app.account }
    if (env.ctx.dry) return { ...mine, state: 'connected', sentence: null }
    const found = await askGithub(
        env.ctx,
        app,
        `app/installations/${app.installationId}`,
    )
    if (!found)
        return {
            ...mine,
            state: 'connected',
            sentence: 'GitHub did not answer. Try again in a moment',
        }
    if (found.status !== 200) {
        const itself = await askGithub(env.ctx, app, 'app')
        const there = (!itself || itself.status === 200) && !tooOld(app)
        return {
            ...mine,
            state: 'removed',
            canConnect: there,
            sentence:
                tooOld(app) ? SET_UP_AGAIN
                : there ?
                    `${BRAND} was removed from GitHub. Connect it again to go on`
                :   `GitHub no longer knows ${BRAND}. The person who runs it has to set it up again`,
        }
    }
    const installation = found.body as Installation
    const manage = installation.html_url
    if (installation.suspended_at)
        return {
            ...mine,
            state: 'removed',
            manage,
            sentence: `${BRAND} was suspended on GitHub. Allow it there again to go on`,
        }
    const repositories = await Promise.all(
        listApps(env.db).map((known) =>
            // Its folder may be gone, which its own page tells.
            githubRepo(known, env.ctx).catch(() => null),
        ),
    )
    if (asked) repositories.push(parseAddress(asked).github)
    const uncovered: string[] = []
    for (const repository of new Set(repositories))
        if (repository && !(await isCovered(env, app, repository)))
            uncovered.push(repository)
    return {
        ...mine,
        state: 'connected',
        manage,
        uncovered,
        sentence:
            uncovered.length > 0 ?
                `GitHub does not let ${BRAND} see ${uncovered.join(', ')}. Choose it on GitHub to go on`
            :   null,
    }
}

export async function connect(env: QueryEnv): Promise<{ url: string | null }> {
    if ((await signInOf(env)) === 'token')
        throw new TransitionError(
            'GitHub is already signed in by a setting of this computer',
        )
    const app = await readGithubApp(env.ctx, env.home)
    if (!app)
        throw new TransitionError(
            'GitHub cannot be connected yet. The person who runs this has to set it up first',
        )
    if (tooOld(app)) throw new TransitionError(SET_UP_AGAIN)
    // Allowed on GitHub without coming back here, as when someone else had to say yes.
    if (!app.public) {
        const answer = await askGithub(env.ctx, app, 'app/installations')
        const [only, ...more] =
            answer?.status === 200 ? (answer.body as Installation[]) : []
        if (only && more.length === 0 && !only.suspended_at) {
            settle(env, app, only)
            return { url: null }
        }
    }
    setMeta(env.db, OUTCOME, null)
    return { url: installUrl(env, app) }
}

const HOME = '<p><a class="btn main" href="/">Go on</a></p>'

// Also where GitHub leads after the choice of apps was changed there.
const notAsked = (): Response =>
    html(
        `<h1>Nothing more to do here.</h1><p>This address works once, for an hour, when it was opened from ${BRAND}.</p>${HOME}`,
        403,
    )

// The session is not sent to a page that another site leads to, so this one leads on by itself.
const goOn = (title: string): Response =>
    html(
        `<h1>${title}</h1>${HOME}`,
        200,
        '<meta http-equiv="refresh" content="1;url=/">',
    )

const noAnswer = (): Response =>
    html(
        `<h1>GitHub did not answer.</h1><p>Connect it again in a moment.</p>${HOME}`,
        502,
    )

function notTaken(env: QueryEnv): Response {
    setMeta(env.db, OUTCOME, 'refused')
    return goOn('GitHub was not connected.')
}

// Anyone may install a public App, so the person signs in to show which are theirs.
function prove(env: QueryEnv, app: GithubApp, installation: number): Response {
    const query = new URLSearchParams({
        client_id: app.clientId ?? '',
        state: newState(env, 'prove', { installation }),
    })
    return new Response(null, {
        status: 303,
        headers: {
            location: `https://github.com/login/oauth/authorize?${query}`,
        },
    })
}

export async function authorized(env: QueryEnv, url: URL): Promise<Response> {
    const app = await readGithubApp(env.ctx, env.home)
    const state = app && useState(env, url, 'prove')
    if (!app || !state) return notAsked()
    const code = url.searchParams.get('code') ?? ''
    const token = await userToken(env.ctx, app, code)
    const theirs =
        token
        && (await askGithub(env.ctx, token, 'user/installations?per_page=100'))
    if (token === null || theirs === null) return noAnswer()
    const found =
        theirs && theirs.status === 200 ?
            (
                theirs.body as { installations: Installation[] }
            ).installations.find(({ id }) => id === state.installation)
        :   undefined
    if (!found) return notTaken(env)
    settle(env, app, found)
    return goOn('GitHub is connected.')
}

export async function connected(env: QueryEnv, url: URL): Promise<Response> {
    const app = await readGithubApp(env.ctx, env.home)
    if (!app || !useState(env, url, 'install')) return notAsked()
    const id = url.searchParams.get('installation_id') ?? ''
    if (url.searchParams.get('setup_action') === 'request') {
        setMeta(env.db, OUTCOME, 'waiting')
        return goOn('Someone has to say yes on GitHub first.')
    }
    // Anyone can write this number: GitHub says whether it is one of this App.
    const found =
        /^\d+$/.test(id) ?
            await askGithub(env.ctx, app, `app/installations/${id}`)
        :   { status: 404, body: null }
    if (!found) return noAnswer()
    if (found.status !== 200) return notTaken(env)
    if (app.public) return prove(env, app, Number(id))
    settle(env, app, found.body as Installation)
    return goOn('GitHub is connected.')
}

const PERMISSIONS = {
    contents: 'write',
    pull_requests: 'write',
    workflows: 'write',
    actions: 'read',
    checks: 'read',
    statuses: 'read',
    metadata: 'read',
}
const EVENTS = ['push', 'pull_request', 'workflow_run', 'check_suite']

export async function setupPage(
    env: QueryEnv,
    request: Request,
): Promise<Response> {
    const url = new URL(request.url)
    if (request.headers.get('x-forwarded-proto') === 'https')
        url.protocol = 'https:'
    if (env.ctx.dry)
        return html('<h1>This is a dry run, so GitHub is left alone.</h1>', 403)
    const organization = url.searchParams.get('organization')
    if (organization !== null && !/^[\w-]+$/.test(organization))
        throw new UsageError('This is not the name of an organization')
    const { baseUrl } = await loadGlobalSettings(env.ctx, env.configDir)
    const base = (baseUrl ?? url.origin).replace(/\/+$/, '')
    const isPublic = url.searchParams.has('public')
    const manifest = {
        name: `${BRAND}-${randomBytes(3).toString('hex')}`,
        url: base,
        redirect_url: `${base}/github/created`,
        setup_url: `${base}/github/connected`,
        setup_on_update: true,
        public: isPublic,
        ...(isPublic && { callback_urls: [`${base}/github/authorized`] }),
        default_permissions: PERMISSIONS,
        // GitHub only delivers to an address it can reach.
        ...(baseUrl?.startsWith('https:') && {
            hook_attributes: { url: `${base}/github/webhook`, active: true },
            default_events: EVENTS,
        }),
    }
    const to = `https://github.com/${organization ? `organizations/${organization}/` : ''}settings/apps/new?state=${newState(env, 'create', { public: isPublic })}`
    const already = await readGithubApp(env.ctx, env.home)
    const response = html(
        `<h1>Set GitHub up.</h1><p>GitHub asks you to confirm a new App named ${manifest.name}, then brings you back here.${already ? ` It takes the place of ${escaped(already.slug)}.` : ''}${manifest.hook_attributes ? '' : ' It will not tell when something changes: that takes an https address, given as baseUrl under [web] in config.toml.'}</p><form method="post" action="${to}"><input type="hidden" name="manifest" value="${escaped(JSON.stringify(manifest))}"><button class="btn main" type="submit">Go to GitHub</button></form>`,
    )
    response.headers.set(
        'content-security-policy',
        "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action https://github.com; frame-ancestors 'none'",
    )
    // Without an origin, GitHub could take the form for a forged one.
    response.headers.set('referrer-policy', 'strict-origin')
    return response
}

export async function created(env: QueryEnv, url: URL): Promise<Response> {
    const state = useState(env, url, 'create')
    if (!state) return notAsked()
    const code = url.searchParams.get('code') ?? ''
    const answer =
        code ?
            await askGithub(
                env.ctx,
                null,
                `app-manifests/${encodeURIComponent(code)}/conversions`,
                'POST',
            )
        :   null
    const given = (answer?.status === 201 ? answer.body : null) as {
        id: number
        slug: string
        pem: string
        webhook_secret: string | null
        client_id: string
        client_secret: string
    } | null
    if (!given?.id || !given.slug || !given.pem)
        return html(
            '<h1>GitHub did not hand the App over.</h1><p>Delete it on GitHub if it is there, then <a class="tap" href="/github/setup">start again</a>.</p>',
            502,
        )
    const app: GithubApp = {
        appId: given.id,
        slug: given.slug,
        pem: given.pem,
        webhookSecret: given.webhook_secret,
        ...(state.public && {
            clientId: given.client_id,
            clientSecret: given.client_secret,
        }),
        public: state.public ?? false,
        installationId: null,
        account: null,
    }
    writeGithubApp(env.home, app)
    setMeta(env.db, OUTCOME, null)
    setToldOf(env.db, null)
    forgetRepositories(env.db)
    return html(
        `<h1>GitHub is set up.</h1><p>What is left is to choose the apps ${BRAND} looks after, on the account that holds them.</p><p><a class="btn main" href="${escaped(installUrl(env, app))}">Connect GitHub</a></p>`,
    )
}

async function bytesOf(request: Request): Promise<Buffer | null> {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of request.body ?? []) {
        size += chunk.length
        if (size > MOST_BYTES) return null
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

function isSigned(body: Buffer, secret: string, given: string | null): boolean {
    const wanted = Buffer.from(
        `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    )
    const got = Buffer.from(given ?? '')
    return got.length === wanted.length && timingSafeEqual(got, wanted)
}

// GitHub signs the body alone, so the same body again is the same delivery sent again.
function isNew(env: QueryEnv, body: Buffer): boolean {
    const hash = hashOf(body.toString())
    const seen = JSON.parse(getMeta(env.db, SEEN) ?? '[]') as string[]
    if (seen.includes(hash)) return false
    setMeta(env.db, SEEN, JSON.stringify([...seen, hash].slice(-MOST_SEEN)))
    return true
}

type Named = { full_name: string }
type Delivery = {
    action?: string
    installation?: { id: number }
    repository?: Named
    repositories_added?: Named[]
}

const refused = (status: number): Response => new Response(null, { status })

export async function delivered(
    env: QueryEnv,
    request: Request,
): Promise<Response> {
    if (request.method !== 'POST') return refused(405)
    const app = await readGithubApp(env.ctx, env.home)
    if (!app?.webhookSecret || env.ctx.dry) return refused(401)
    const body = await bytesOf(request)
    if (!body) return refused(413)
    const signature = request.headers.get('x-hub-signature-256')
    if (!isSigned(body, app.webhookSecret, signature)) return refused(401)
    let said: Delivery
    try {
        said = JSON.parse(body.toString()) as Delivery
    } catch {
        return refused(400)
    }
    const accepted = new Response(null, { status: 202 })
    if (!app.installationId || said.installation?.id !== app.installationId)
        return accepted
    const event = request.headers.get('x-github-event') ?? ''
    if (event.startsWith('installation')) forgetRepositories(env.db)
    if (
        event === 'installation'
        && /^(deleted|suspend)$/.test(said.action ?? '')
    ) {
        setToldOf(env.db, null)
        return accepted
    }
    setToldOf(env.db, app.account)
    // A run of the checks is told three times, and only its end says something.
    const isEarly =
        /^(workflow_run|check_suite)$/.test(event)
        && said.action !== 'completed'
    if (!isEarly && isNew(env, body))
        lookAt(
            env,
            [said.repository, ...(said.repositories_added ?? [])].flatMap(
                (named) => named?.full_name ?? [],
            ),
        )
    return accepted
}
