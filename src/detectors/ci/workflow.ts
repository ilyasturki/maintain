export type Step = {
    uses?: string
    with?: Record<string, string>
    run?: string
    dir?: string
}

const CHECKOUT =
    'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1'

export const SETUP = {
    bun: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0',
    node: 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
    nix: 'cachix/install-nix-action@f0447bf06aa65bf41cbcb8dc59be1676534b620c # v32.1.1',
    go: 'actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0',
    rust: 'dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31 # v1',
    python: 'actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0',
} as const

function scalar(value: string): string {
    return /^[\w./*$-][^#]*$/.test(value) && !value.includes(': ') ?
            value
        :   JSON.stringify(value)
}

function render(step: Step): string[] {
    const lines: string[] = []
    const first = step.uses ? `uses: ${step.uses}` : `run: ${scalar(step.run!)}`
    lines.push(`            - ${first}`)
    if (step.uses && step.with) {
        lines.push('              with:')
        for (const [key, value] of Object.entries(step.with))
            lines.push(`                  ${key}: ${scalar(value)}`)
    }
    if (step.dir) lines.push(`              working-directory: ${step.dir}`)
    return lines
}

export function buildWorkflow(steps: Step[]): string {
    const all: Step[] = [{ uses: CHECKOUT }, ...steps]
    const seen = new Set<string>()
    const unique = all.filter((step) => {
        const key = JSON.stringify(step)
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
    return [
        'name: CI',
        '',
        'on:',
        '    push:',
        '    pull_request:',
        '',
        'permissions:',
        '    contents: read',
        '',
        'jobs:',
        '    test:',
        '        runs-on: ubuntu-latest',
        '        steps:',
        ...unique.flatMap(render),
        '',
    ].join('\n')
}
