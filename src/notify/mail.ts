import { randomUUID } from 'node:crypto'
import { escaped } from '../api/plain-page.ts'
import { BRAND } from '../core/brand.ts'
import type { Ctx } from '../core/ctx.ts'
import { rememberSecret } from '../core/scrub.ts'
import type { MailSettings } from '../core/settings.ts'
import type { Address } from './person.ts'
import { MailError, parseServer, sendMail } from './smtp.ts'
import type { Told } from './types.ts'

export type Picture = { type: string; bytes: Uint8Array }

export type Letter = {
    to: string
    subject: string
    heading: string
    blocks: Told['blocks']
    button: { label: string; href: string }
    // Stops these mails.
    stop: string
    picture: Picture | null
    at: Date
}

const PRINTABLE = /^[\x20-\x7e]{0,66}$/

// A header's words: nothing of them can end a line or start another header (RFC 2047).
export function headerText(text: string): string {
    const flat = text.replace(/[\s\p{Cc}]+/gu, ' ').trim()
    if (PRINTABLE.test(flat) && !flat.includes('=?')) return flat
    const words: string[] = []
    let chunk = ''
    for (const sign of flat) {
        if (Buffer.byteLength(chunk + sign) > 42) {
            words.push(chunk)
            chunk = ''
        }
        chunk += sign
    }
    words.push(chunk)
    return words
        .map((word) => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`)
        .join('\r\n ')
}

const wrapped = (bytes: Uint8Array | string): string =>
    (
        Buffer.from(bytes)
            .toString('base64')
            .match(/.{1,76}/g) ?? []
    ).join('\r\n')

function plainText(letter: Letter): string {
    return [
        letter.heading,
        ...letter.blocks.map((block) =>
            [
                ...(block.title ? [block.title] : []),
                ...block.lines.map((line) =>
                    block.title ? `- ${line}` : line,
                ),
            ].join('\n'),
        ),
        `${letter.button.label}: ${letter.button.href}`,
        `Stop these mails: ${letter.stop}`,
    ].join('\n\n')
}

const FONT = 'font-family:system-ui,-apple-system,Segoe UI,sans-serif'

function page(letter: Letter, image: string | null): string {
    const blocks = letter.blocks
        .map(
            (block) =>
                `${block.title ? `<h3 style="margin:22px 0 6px;font-size:17px">${escaped(block.title)}</h3>` : ''}${block.lines
                    .map(
                        (line) =>
                            `<p style="margin:0 0 8px;font-size:17px;line-height:1.4">${escaped(line)}</p>`,
                    )
                    .join('')}`,
        )
        .join('')
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#ffffff;color:#1f1a04;${FONT}"><div style="max-width:600px;margin:0 auto">${image ? `<img src="cid:${image}" alt="" style="display:block;width:100%;height:auto;max-height:420px;object-fit:cover;object-position:top">` : ''}<div style="background:#ffdf4a;padding:24px 20px 28px"><p style="margin:0 0 14px;font-weight:700">${escaped(BRAND)}</p><h2 style="margin:0 0 12px;font-size:30px;line-height:1.15">${escaped(letter.heading)}</h2>${blocks}<p style="margin:24px 0 0"><a href="${escaped(letter.button.href)}" style="display:inline-block;background:#1f1a04;color:#ffdf4a;padding:13px 22px;border-radius:6px;text-decoration:none;font-weight:600">${escaped(letter.button.label)}</a></p></div><p style="margin:0;padding:16px 20px;font-size:13px;color:#5c5c5c"><a href="${escaped(letter.stop)}" style="color:#5c5c5c">Stop these mails</a></p></div></body></html>`
}

// RFC 5322 and MIME: every body in base64, so no line is long or opens with a dot.
export function compose(from: string, letter: Letter): string {
    const part = (type: string, body: string): string =>
        `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapped(body)}`
    const joined = (
        kind: string,
        parts: string[],
    ): { type: string; body: string } => {
        const edge = randomUUID()
        return {
            type: `multipart/${kind}; boundary="${edge}"`,
            body: `${parts.map((each) => `--${edge}\r\n${each}`).join('\r\n')}\r\n--${edge}--`,
        }
    }
    const image = letter.picture ? `${randomUUID()}@${BRAND}` : null
    const words = joined('alternative', [
        part('text/plain', plainText(letter)),
        part('text/html', page(letter, image)),
    ])
    const whole =
        letter.picture ?
            joined('related', [
                `Content-Type: ${words.type}\r\n\r\n${words.body}`,
                `Content-Type: ${letter.picture.type}\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <${image}>\r\nContent-Disposition: inline\r\n\r\n${wrapped(letter.picture.bytes)}`,
            ])
        :   words
    return [
        `Date: ${letter.at.toUTCString().replace('GMT', '+0000')}`,
        `From: ${BRAND} <${from}>`,
        `To: <${letter.to}>`,
        `Subject: ${headerText(letter.subject)}`,
        `Message-ID: <${randomUUID()}@${from.split('@')[1]}>`,
        'Auto-Submitted: auto-generated',
        `List-Unsubscribe: <${letter.stop}>`,
        // One press in the mail app, which only an https link can take (RFC 8058).
        ...(letter.stop.startsWith('https:') ?
            ['List-Unsubscribe-Post: List-Unsubscribe=One-Click']
        :   []),
        'MIME-Version: 1.0',
        `Content-Type: ${whole.type}`,
        '',
        whole.body,
        '',
    ].join('\r\n')
}

export async function post(
    ctx: Ctx,
    settings: MailSettings,
    letter: Letter,
): Promise<void> {
    const server = parseServer(settings.server)
    if (!server) throw new MailError('The mail server is not set up.')
    let password: string | null = null
    if (server.user) {
        password =
            settings.passwordFile ?
                ((await ctx.readFile(settings.passwordFile))?.trim() ?? null)
            :   null
        if (!password)
            throw new MailError('The password for the mail server is missing.')
        rememberSecret(password)
    }
    await sendMail(
        ctx,
        server,
        password,
        { from: settings.from, to: letter.to },
        compose(settings.from, letter),
    )
}

export function links(
    base: string,
    { token }: Pick<Address, 'token'>,
): { confirm: string; stop: string } {
    return {
        confirm: `${base}/mail/confirm?k=${token}`,
        stop: `${base}/mail/stop?k=${token}`,
    }
}
