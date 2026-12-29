import { rememberSecret } from '../core/scrub.ts'
import type { Ctx } from '../core/ctx.ts'
import type { NotifySettings } from '../core/settings.ts'
import { type Message, PRIORITY_NUMBER } from './types.ts'

export function channelNames(settings: NotifySettings): string[] {
    return [
        ...(settings.ntfy ? ['ntfy'] : []),
        ...(settings.webhook ? ['webhook'] : []),
    ]
}

async function post(
    ctx: Ctx,
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
): Promise<void> {
    const response = await ctx.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok)
        throw new Error(`HTTP ${response.status} from ${new URL(url).host}`)
}

export function ntfyPayload(
    topic: string,
    message: Message,
): Record<string, unknown> {
    return {
        topic,
        title: message.title,
        message: message.body,
        priority: PRIORITY_NUMBER[message.priority],
        ...(message.link ? { click: message.link } : {}),
    }
}

export function webhookPayload(message: Message): Record<string, unknown> {
    return {
        kind: message.kind,
        title: message.title,
        body: message.body,
        priority: message.priority,
        link: message.link,
        sections: message.sections,
    }
}

export type Send = { name: string; send(): Promise<void> }

// Only the channels not yet done are tried, so a retry never repeats a push that went through.
export async function deliver(
    ctx: Ctx,
    settings: NotifySettings,
    message: Message,
    alreadyDone: string[],
    own: Send[] = [],
): Promise<{ done: string[]; errors: Record<string, string> }> {
    const done = [...alreadyDone]
    const errors: Record<string, string> = {}
    const attempt = async (
        name: string,
        send: () => Promise<void>,
    ): Promise<void> => {
        if (done.includes(name)) return
        try {
            await send()
            done.push(name)
        } catch (error) {
            errors[name] =
                error instanceof Error ? error.message : String(error)
        }
    }
    // A message of the person's own goes nowhere else.
    if (settings.ntfy && !message.only) {
        const ntfy = settings.ntfy
        await attempt('ntfy', async () => {
            const token =
                ntfy.tokenFile ?
                    (await ctx.readFile(ntfy.tokenFile))?.trim()
                :   null
            rememberSecret(token)
            if (ntfy.tokenFile && !token)
                throw new Error(
                    `token file ${ntfy.tokenFile} is missing or empty`,
                )
            await post(
                ctx,
                `${ntfy.url}/`,
                ntfyPayload(ntfy.topic, message),
                token ? { authorization: `Bearer ${token}` } : {},
            )
        })
    }
    if (settings.webhook && !message.only) {
        const webhook = settings.webhook
        await attempt('webhook', () =>
            post(ctx, webhook.url, webhookPayload(message)),
        )
    }
    for (const each of own) await attempt(each.name, each.send)
    return { done, errors }
}
