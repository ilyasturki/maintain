import { BRAND } from '../core/brand.ts'

export const escaped = (text: string): string =>
    text.replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`)

export function html(body: string, status = 200, head = ''): Response {
    return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${BRAND}</title><link rel="stylesheet" href="/look/look.css">${head}</head><body><header class="top"><a class="brand" href="/"><i></i>${BRAND}</a></header><main class="gate">${body}</main></body></html>`,
        {
            status,
            headers: {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
            },
        },
    )
}
