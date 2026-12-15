const TAG = /<(\/?)([A-Za-z!?])/g

export const escapeTags = (text: string): string =>
    text.replace(TAG, '&lt;$1$2')

export function untrusted(text: string, max = 4000): string {
    const safe = escapeTags(text)
    return safe.length > max ?
            `${safe.slice(0, max)}\n[cut at ${max} characters]`
        :   safe
}
