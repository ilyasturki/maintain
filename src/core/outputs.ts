import { basename, dirname } from 'node:path'

// Names only an installer or a build ever uses.
export const INSTALLED = [
    'node_modules',
    '.pnpm-store',
    '__pycache__',
    '.venv',
    '.pytest_cache',
    '.mypy_cache',
    '.ruff_cache',
    '.next',
    '.nuxt',
    '.output',
    '.svelte-kit',
    '.astro',
    '.angular',
    '.turbo',
    '.parcel-cache',
    '.cache',
    '.gradle',
    '.direnv',
    '.expo',
    '.vercel',
    '.netlify',
    '.wrangler',
    '.yarn/cache',
    '.yarn/unplugged',
    '.yarn/install-state.gz',
    '*.tsbuildinfo',
]

// Names a person may also give their own code: only beside a manifest, and only while untracked.
const BESIDE = [
    'dist',
    'build',
    'out',
    'coverage',
    'target',
    'vendor',
    'venv',
    'result',
]

const MANIFESTS = new Set([
    'package.json',
    'Cargo.toml',
    'go.mod',
    'pyproject.toml',
    'composer.json',
    'flake.nix',
])

export function outputPatterns(tracked: string[]): string[] {
    const roots = new Set([''])
    for (const file of tracked)
        if (MANIFESTS.has(basename(file)) && !file.includes('node_modules/'))
            roots.add(dirname(file) === '.' ? '' : `${dirname(file)}/`)
    const beside = [...roots]
        .toSorted()
        .flatMap((root) => BESIDE.map((name) => `${root}${name}`))
        .filter(
            (path) =>
                !tracked.some(
                    (file) => file === path || file.startsWith(`${path}/`),
                ),
        )
    return [...INSTALLED, ...beside.map((path) => `/${path}`)]
}

export function isOutput(tracked: string[]): (path: string) => boolean {
    const globs = outputPatterns(tracked).map((pattern) => {
        const rooted = pattern.startsWith('/')
        const name = rooted ? pattern.slice(1) : pattern
        const body = name
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replaceAll('*', '[^/]*')
        return new RegExp(`${rooted ? '^' : '(^|/)'}${body}(/|$)`)
    })
    return (path) => globs.some((glob) => glob.test(path))
}
