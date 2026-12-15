import type { Finding } from '../core/finding.ts'

const LOCKFILES = [
    '**/bun.lock',
    '**/bun.lockb',
    '**/package-lock.json',
    '**/pnpm-lock.yaml',
    '**/yarn.lock',
    '**/flake.lock',
    '**/go.sum',
    '**/Cargo.lock',
    '**/uv.lock',
    '**/poetry.lock',
]

const MANIFESTS = [
    ...LOCKFILES,
    '**/package.json',
    '**/VERSION',
    '**/flake.nix',
    '**/go.mod',
    '**/Cargo.toml',
    '**/pyproject.toml',
    '**/requirements*.txt',
]

const SOURCE = [
    '**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,svelte,vue,go,rs,py,nix,css,html}',
    '**/*.{json,toml,md,txt,sh}',
]

const VERSION_FILES = [
    '**/{VERSION,package.json,package-lock.json,flake.nix,Cargo.toml,Cargo.lock,pyproject.toml,build.gradle,build.gradle.kts}',
]

const WORKFLOWS = ['.github/workflows/*.{yml,yaml}']

const WORKFLOW_LIKE = ['.github/**']

type Row = { allow: string[]; deny: string[] }

export const KIND_PATHS: Record<string, Row> = {
    deps: { allow: [...MANIFESTS, ...SOURCE], deny: WORKFLOW_LIKE },
    security: { allow: [...MANIFESTS, ...SOURCE], deny: WORKFLOW_LIKE },
    'security/vuln': { allow: [...MANIFESTS, ...SOURCE], deny: WORKFLOW_LIKE },
    ci: { allow: [...WORKFLOWS, ...SOURCE], deny: LOCKFILES },
    'hygiene/no-readme': { allow: ['README*', 'docs/**'], deny: [] },
    hygiene: { allow: SOURCE, deny: [...WORKFLOW_LIKE, ...LOCKFILES] },
    review: { allow: SOURCE, deny: [...WORKFLOW_LIKE, ...LOCKFILES] },
    release: { allow: VERSION_FILES, deny: WORKFLOW_LIKE },
}

export const NEVER = [
    '.git/**',
    '**/.git/**',
    '.maintain.toml',
    '**/.maintain.toml',
]

export function kindPaths(finding: Finding): Row {
    const row = KIND_PATHS[finding.detector]
        ?? KIND_PATHS[finding.watcher] ?? {
            allow: SOURCE,
            deny: [...WORKFLOW_LIKE, ...LOCKFILES],
        }
    if (finding.fix === 'feature' && /dependenc/i.test(finding.detail))
        return {
            allow: [...row.allow, ...MANIFESTS],
            deny: row.deny.filter((glob) => !LOCKFILES.includes(glob)),
        }
    return row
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
