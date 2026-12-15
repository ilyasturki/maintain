const PACKAGE =
    /^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~+-]*)*$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+~-]*$/
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/

export const isPackageName = (value: string): boolean =>
    value.length <= 214 && PACKAGE.test(value) && !value.includes('..')

export const isVersion = (value: string): boolean =>
    value.length <= 100 && VERSION.test(value)

export const isBranchName = (value: string): boolean =>
    value.length <= 200
    && BRANCH.test(value)
    && !value.includes('..')
    && !value.endsWith('/')
    && !value.endsWith('.lock')

export const isFlakeInput = (value: string): boolean =>
    value.length <= 100 && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value)

export function usable<T extends { name: string; target: string }>(
    entries: T[],
): T[] {
    return entries.filter(
        (entry) => isPackageName(entry.name) && isVersion(entry.target),
    )
}
