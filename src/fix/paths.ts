import { isRepoPath } from '../core/inside.ts'
import type { Finding } from '../core/finding.ts'

const LOCKFILES = [
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'deno.lock',
    'flake.lock',
    'go.sum',
    'go.work.sum',
    'Cargo.lock',
    'uv.lock',
    'poetry.lock',
    'pdm.lock',
    'Pipfile.lock',
    'pixi.lock',
    'composer.lock',
    'Gemfile.lock',
    'gems.locked',
    'mix.lock',
    'pubspec.lock',
    'Podfile.lock',
    'Package.resolved',
    'packages.lock.json',
    'gradle.lockfile',
    'verification-metadata.xml',
    'gomod2nix.toml',
].map((name) => `**/${name}`)

export const isLockfile = (path: string): boolean =>
    LOCKFILES.some((pattern) => new Bun.Glob(pattern).match(path))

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
    'user/request': { allow: ['**'], deny: WORKFLOW_LIKE },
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

export function repairable(path: string): boolean {
    return (
        isRepoPath(path)
        && !NEVER.some((pattern) => new Bun.Glob(pattern).match(path))
        && !new Bun.Glob('.github/**').match(path)
    )
}
