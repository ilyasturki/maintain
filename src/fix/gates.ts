import type { DiffSummary, Proof } from '../core/attempts.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Detector } from '../core/detector.ts'
import { type Finding, fingerprint } from '../core/finding.ts'
import type { FixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import { SEVERITIES, type Severity } from '../core/types.ts'
import type { FixEnv } from './env.ts'
import { gitOut } from './git.ts'
import { isTestFile } from './proof.ts'

export type Change = { path: string; status: string }

export type Diff = {
    summary: DiffSummary
    changes: Change[]
    addedLines: string[]
}

export async function computeDiff(
    env: FixEnv,
    cwd: string,
    base: string,
): Promise<Diff> {
    const numstat = await gitOut(env, cwd, [
        'diff',
        '--cached',
        '--no-renames',
        '--numstat',
        base,
    ])
    const names = await gitOut(env, cwd, [
        'diff',
        '--cached',
        '--no-renames',
        '--name-status',
        base,
    ])
    const patch = await gitOut(env, cwd, [
        'diff',
        '--cached',
        '--no-renames',
        '-U0',
        base,
    ])
    const files = numstat
        .split('\n')
        .filter(Boolean)
        .map((line) => {
            const [added, removed, ...rest] = line.split('\t')
            return {
                path: rest.join('\t'),
                added: added === '-' ? 0 : Number(added),
                removed: removed === '-' ? 0 : Number(removed),
            }
        })
    return {
        summary: {
            files,
            total: {
                added: files.reduce((n, f) => n + f.added, 0),
                removed: files.reduce((n, f) => n + f.removed, 0),
            },
        },
        changes: names
            .split('\n')
            .filter(Boolean)
            .map((line) => {
                const [status, ...rest] = line.split('\t')
                return { status: status as string, path: rest.join('\t') }
            }),
        addedLines: patch
            .split('\n')
            .filter((line) => line.startsWith('+') && !line.startsWith('+++ '))
            .map((line) => line.slice(1)),
    }
}

function globMatch(patterns: string[], path: string): boolean {
    return patterns.some((pattern) => new Bun.Glob(pattern).match(path))
}

const SECRET_NAMES = [
    '.env',
    '.env.*',
    '**/.env',
    '**/.env.*',
    '*.pem',
    '**/*.pem',
    '*.key',
    '**/*.key',
    '**/id_rsa*',
    'id_rsa*',
    '**/id_ed25519*',
    'id_ed25519*',
    '*.p12',
    '**/*.p12',
    '*.keystore',
    '**/*.keystore',
    '**/credentials.json',
    'credentials.json',
    '**/service-account*.json',
    'service-account*.json',
    '**/secrets/**',
]

const SECRET_OK = /\.env\.(example|sample|template)$/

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

export const KIND_ALLOW: Record<string, string[]> = {
    'hygiene/no-readme': ['README*', 'docs/**'],
}

export function isSecretFile(path: string): boolean {
    return !SECRET_OK.test(path) && globMatch(SECRET_NAMES, path)
}

export type PathPolicy = { allowed: string[]; agent: boolean; extra: string[] }

export function pathPolicyFor(
    finding: Finding,
    agent: boolean,
    extra: string[],
): PathPolicy {
    const allowed =
        !agent && finding.recipe ?
            finding.recipe.allowedPaths
        :   (KIND_ALLOW[finding.detector] ?? ['**'])
    return { allowed, agent, extra }
}

function proof(name: string, ok: boolean, detail: string, ms = 0): Proof {
    return { name, ok, detail, durationMs: ms }
}

export function gatePaths(
    diff: Diff,
    finding: Finding,
    policy: PathPolicy,
    limits: FixLimits,
): Proof {
    const bad: string[] = []
    for (const { path } of diff.changes) {
        const reasons: string[] = []
        if (
            path === '.git'
            || path.startsWith('.git/')
            || path.includes('/.git/')
        )
            reasons.push('inside .git')
        if (isSecretFile(path)) reasons.push('a secret file name')
        if (!globMatch([...policy.allowed, ...policy.extra], path))
            reasons.push('outside the allowed paths')
        if (policy.agent) {
            if (
                path.startsWith('.github/workflows/')
                && finding.watcher !== 'ci'
            )
                reasons.push('a workflow file')
            if (
                globMatch(LOCKFILES, path)
                && finding.watcher !== 'deps'
                && finding.watcher !== 'security'
                && !(
                    finding.fix === 'feature'
                    && /dependenc/i.test(finding.detail)
                )
            )
                reasons.push('a lockfile')
        }
        if (reasons.length) bad.push(`${path} (${reasons.join(', ')})`)
    }
    const lines = diff.summary.total.added + diff.summary.total.removed
    const files = diff.summary.files.length
    if (lines > limits.maxChangedLines)
        bad.push(`${lines} changed lines, over ${limits.maxChangedLines}`)
    if (files > limits.maxFiles)
        bad.push(`${files} files, over ${limits.maxFiles}`)
    return proof(
        'gate:paths',
        bad.length === 0,
        bad.length === 0 ?
            `${files} files, ${lines} changed lines, all in the allowed paths`
        :   bad.join('; '),
    )
}

const SKIP =
    /\.(skip|only)\b|\b(xit|xdescribe|xtest)\(|@pytest\.mark\.skip|\bt\.Skip(Now)?\(|#\[ignore\]|\btest\.todo\b/

export function gateTests(diff: Diff): Proof {
    const deleted = diff.changes
        .filter((c) => c.status === 'D' && isTestFile(c.path))
        .map((c) => c.path)
    const skipped = diff.addedLines.filter((line) => SKIP.test(line))
    const problems = [
        ...(deleted.length ?
            [`deleted test files: ${deleted.join(', ')}`]
        :   []),
        ...(skipped.length ?
            [`newly skipped or focused tests: ${skipped[0]?.trim()}`]
        :   []),
    ]
    return proof(
        'gate:tests-kept',
        problems.length === 0,
        problems.length === 0 ?
            'no test file deleted, no test newly skipped'
        :   problems.join('; '),
    )
}

const SECRET_PATTERNS: [string, RegExp][] = [
    ['an AWS access key', /AKIA[0-9A-Z]{16}/],
    ['a private key block', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
    ['a GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
    ['a GitHub token', /\bgithub_pat_[A-Za-z0-9_]{50,}\b/],
    ['a Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
    ['an Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
    ['an API key', /\bsk-[A-Za-z0-9]{32,}\b/],
    ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
    [
        'a hard-coded credential',
        /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*['"][A-Za-z0-9/+_=-]{16,}['"]/i,
    ],
]

export function gateSecrets(diff: Diff): Proof {
    for (const line of diff.addedLines)
        for (const [label, pattern] of SECRET_PATTERNS)
            if (pattern.test(line))
                return proof(
                    'gate:no-secret',
                    false,
                    `an added line looks like ${label}`,
                )
    return proof('gate:no-secret', true, 'no secret pattern in the added lines')
}

export type Key = string

export type ScanResult = {
    findings: Map<Key, { severity: Severity; detector: string; title: string }>
    errors: Map<string, string>
}

export async function scanClone(
    ctx: Ctx,
    detectors: Detector[],
    app: App,
    root: string,
): Promise<ScanResult> {
    const cloneApp: App = { ...app, path: root }
    const result: ScanResult = { findings: new Map(), errors: new Map() }
    for (const detector of detectors) {
        if (!detector.applies(cloneApp)) continue
        try {
            for (const raw of await detector.run(cloneApp, ctx))
                result.findings.set(
                    fingerprint(app.id, detector.id, raw.kind, raw.subject),
                    {
                        severity: raw.severity,
                        detector: detector.id,
                        title: raw.title,
                    },
                )
        } catch (error) {
            result.errors.set(
                detector.id,
                error instanceof Error ? error.message : String(error),
            )
        }
    }
    return result
}

export function gateDetector(
    finding: Finding,
    after: ScanResult,
    fixedKey: Key,
): Proof {
    if (finding.watcher === 'review')
        return proof(
            'gate:detector-clean',
            true,
            'a review finding has no detector to rerun: the proof command and the other gates decide',
        )
    if (finding.detector.startsWith('ci/'))
        return proof(
            'gate:detector-clean',
            true,
            'a CI detector reads the remote runs: the post-merge watch checks it',
        )
    const error = after.errors.get(finding.detector)
    if (error)
        return proof(
            'gate:detector-clean',
            false,
            `${finding.detector} failed on the fixed tree: ${error}`,
        )
    const still = after.findings.has(fixedKey)
    return proof(
        'gate:detector-clean',
        !still,
        still ?
            `${finding.detector} still reports this finding`
        :   `${finding.detector} no longer reports this finding`,
    )
}

export function gateNoNew(before: ScanResult, after: ScanResult): Proof {
    const floor = SEVERITIES.indexOf('medium')
    const fresh = [...after.findings.entries()].filter(
        ([key, f]) =>
            !before.findings.has(key)
            && SEVERITIES.indexOf(f.severity) <= floor,
    )
    const broken = [...after.errors.entries()].filter(
        ([id]) => !before.errors.has(id),
    )
    const problems = [
        ...fresh.map(([, f]) => `${f.severity} ${f.detector}: ${f.title}`),
        ...broken.map(
            ([id, message]) => `${id} failed after the fix: ${message}`,
        ),
    ]
    return proof(
        'gate:no-new-findings',
        problems.length === 0,
        problems.length === 0 ?
            'a scan of the clone shows nothing new at medium or above'
        :   problems.join('; '),
    )
}
