import type { Finding } from '../core/finding.ts'

const MANIFESTS = [
    '**/package.json',
    '**/bun.lock',
    '**/bun.lockb',
    '**/package-lock.json',
    '**/pnpm-lock.yaml',
    '**/yarn.lock',
    '**/VERSION',
    '**/flake.nix',
    '**/flake.lock',
    '**/go.mod',
    '**/go.sum',
    '**/Cargo.toml',
    '**/Cargo.lock',
    '**/pyproject.toml',
    '**/requirements*.txt',
    '**/uv.lock',
    '**/poetry.lock',
]

const SOURCE = [
    '**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,svelte,vue,go,rs,py,nix,css,html}',
    '**/*.{json,toml,md,txt,sh}',
]

const WORKFLOWS = ['.github/workflows/*.{yml,yaml}']

const WORKFLOW_LIKE = ['.github/**']

type Row = { allow: string[]; deny: string[] }

export const KIND_PATHS: Record<string, Row> = {
    deps: { allow: [...MANIFESTS, ...SOURCE], deny: WORKFLOW_LIKE },
    security: { allow: [...MANIFESTS, ...SOURCE], deny: WORKFLOW_LIKE },
    ci: { allow: [...WORKFLOWS, ...SOURCE], deny: [] },
    'hygiene/no-readme': { allow: ['README*', 'docs/**'], deny: [] },
    hygiene: { allow: SOURCE, deny: WORKFLOW_LIKE },
    review: { allow: SOURCE, deny: WORKFLOW_LIKE },
}

export const NEVER = [
    '.git/**',
    '**/.git/**',
    '.maintain.toml',
    '**/.maintain.toml',
]

export function kindPaths(finding: Finding): Row {
    return (
        KIND_PATHS[finding.detector]
        ?? KIND_PATHS[finding.watcher] ?? { allow: SOURCE, deny: WORKFLOW_LIKE }
    )
}

export function isOutsideRepo(path: string): boolean {
    return path.startsWith('/') || path.split('/').includes('..')
}

export function repairable(path: string): boolean {
    return (
        !isOutsideRepo(path)
        && !NEVER.some((pattern) => new Bun.Glob(pattern).match(path))
        && !new Bun.Glob('.github/**').match(path)
    )
}
