export const reduced = matchMedia('(prefers-reduced-motion: reduce)')
export const desk = matchMedia('(min-width: 701px)')

const SPRING =
    'linear(0, 0.009, 0.035 2.1%, 0.141 4.4%, 0.723 12.9%, 0.938 16.7%, 1.017 20.4%, 1.03 24%, 1.017 32%, 1.001 45%, 1)'
export const OPENING = 900

export function slide(
    node: Element | null | undefined,
    by: number,
): Promise<unknown> {
    if (!node || reduced.matches || Math.abs(by) < 1) return Promise.resolve()
    return node
        .animate(
            [{ transform: `translateY(${by}px)` }, { transform: 'none' }],
            { duration: OPENING, easing: SPRING },
        )
        .finished.catch(() => {})
}
