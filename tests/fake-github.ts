import { createHmac, generateKeyPairSync, verify } from 'node:crypto'

export const SECRET = "It's a Secret to Everybody"
export const TOKEN = 'TEST-installation-token'

const KEYS = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
})
export const PEM = KEYS.privateKey

export type Installed = {
    id: number
    account?: string
    repositories: string[]
    suspended?: boolean
}

export function claimsOf(jwt: string): Record<string, unknown> {
    const [head, claims, signature] = jwt.split('.') as [string, string, string]
    const signed = verify(
        'RSA-SHA256',
        Buffer.from(`${head}.${claims}`),
        KEYS.publicKey,
        Buffer.from(signature, 'base64url'),
    )
    if (!signed) throw new Error('the App did not sign this')
    return JSON.parse(Buffer.from(claims, 'base64url').toString())
}

// What api.github.com answers an App, from the installations put in it.
export function fakeGithub() {
    const hub = {
        installations: [] as Installed[],
        // Those the person who signs in can reach.
        theirs: [] as number[],
        appGone: false,
        down: null as null | (() => Response),
        code: 'TEST-code',
        secret: SECRET as string | null,
        asked: [] as string[],
        answer(request: Request): Response | Promise<Response> {
            const path = new URL(request.url).pathname.slice(1)
            hub.asked.push(`${request.method} ${path}`)
            if (hub.down) return hub.down()
            const say = (body: unknown, status = 200) =>
                Response.json(body, { status })
            const missing = say({ message: 'Not Found' }, 404)
            if (path.startsWith('app-manifests/')) {
                if (path !== `app-manifests/${hub.code}/conversions`)
                    return missing
                hub.code = ''
                return say(
                    {
                        id: 7,
                        slug: 'maintain-test',
                        pem: PEM,
                        webhook_secret: hub.secret,
                        client_id: 'TEST-client',
                        client_secret: 'TEST-client-secret',
                    },
                    201,
                )
            }
            if (path === 'login/oauth/access_token')
                return request.json().then((body) => {
                    const given = body as Record<string, string>
                    return say(
                        (
                            given.client_secret === 'TEST-client-secret'
                                && given.code === 'TEST-user-code'
                        ) ?
                            { access_token: 'TEST-user-token' }
                        :   { error: 'bad_verification_code' },
                    )
                })
            const jwt = request.headers.get('authorization')?.slice(7) ?? ''
            if (path === 'user/installations')
                return jwt === 'TEST-user-token' ?
                        say({
                            installations: hub.installations
                                .filter(({ id }) => hub.theirs.includes(id))
                                .map(({ id, account }) => ({
                                    id,
                                    account: { login: account ?? 'sam' },
                                    html_url: `https://github.com/settings/installations/${id}`,
                                    suspended_at: null,
                                })),
                        })
                    :   say({ message: 'Bad credentials' }, 401)
            if (hub.appGone || claimsOf(jwt).iss !== '7')
                return say({ message: 'Integration not found' }, 401)
            const shown = (found: Installed) =>
                say({
                    id: found.id,
                    account: { login: found.account ?? 'sam' },
                    html_url: `https://github.com/settings/installations/${found.id}`,
                    suspended_at:
                        found.suspended ? '2026-03-01T00:00:00Z' : null,
                })
            if (path === 'app') return say({ id: 7 })
            if (path === 'app/installations')
                return say(
                    hub.installations.map(({ id, suspended }) => ({
                        id,
                        account: { login: 'sam' },
                        suspended_at: suspended ? 'then' : null,
                    })),
                )
            const [, id, token] =
                /^app\/installations\/(\d+)(\/access_tokens)?$/.exec(path) ?? []
            const [, repository] =
                /^repos\/(.+)\/installation$/.exec(path) ?? []
            const found = hub.installations.find((one) =>
                id ?
                    one.id === Number(id)
                :   one.repositories.includes(repository ?? ''),
            )
            if (!found) return missing
            if (!token) return shown(found)
            if (found.suspended) return say({ message: 'suspended' }, 403)
            return say(
                {
                    token: TOKEN,
                    expires_at: new Date(Date.now() + 3600_000).toISOString(),
                },
                201,
            )
        },
    }
    return hub
}

export const signed = (body: string, secret = SECRET): string =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
