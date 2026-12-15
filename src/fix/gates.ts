import type { DiffSummary, Proof } from '../core/attempts.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Detector } from '../core/detector.ts'
import { type Finding, fingerprint, waitsForOwner } from '../core/finding.ts'
import type { FixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import { SEVERITIES, type Severity } from '../core/types.ts'
import type { FixEnv } from './env.ts'
import { gitOut } from './git.ts'
import { NEVER, isOutsideRepo, kindPaths } from './paths.ts'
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

export function isSecretFile(path: string): boolean {
    return !SECRET_OK.test(path) && globMatch(SECRET_NAMES, path)
}

export type PathPolicy = { allowed: string[]; deny: string[]; extra: string[] }

export function pathPolicyFor(
    finding: Finding,
    how: 'recipe' | 'agent',
    extra: string[],
): PathPolicy {
    if (how === 'recipe' && finding.recipe)
        return { allowed: finding.recipe.allowedPaths, deny: [], extra }
    const row = kindPaths(finding)
    return { allowed: row.allow, deny: row.deny, extra }
}

function proof(name: string, ok: boolean, detail: string, ms = 0): Proof {
    return { name, ok, detail, durationMs: ms }
}

export function gatePaths(
    diff: Diff,
    policy: PathPolicy,
    limits: FixLimits,
): Proof {
    const bad: string[] = []
    for (const { path } of diff.changes) {
        const reasons: string[] = []
        if (isOutsideRepo(path)) reasons.push('outside the repository')
        if (globMatch(NEVER, path)) reasons.push('a file the tool never edits')
        if (isSecretFile(path)) reasons.push('a secret file name')
        if (globMatch(policy.deny, path))
            reasons.push('not allowed for this kind')
        if (!globMatch([...policy.allowed, ...policy.extra], path))
            reasons.push('outside the allowed paths')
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

const ASSERTION = /\bexpect\(|\bassert|\bt\.(?:Error|Fatal)/g
const SNAPSHOT = /(^|\/)__snapshots__\/|\.snap$|\.snapshot$/

const count = (text: string): number => text.match(ASSERTION)?.length ?? 0

const plural = (n: number, word: string): string =>
    `${n} ${word}${n === 1 ? '' : 's'}`

function failingTestNamed(finding: Finding, path: string): boolean {
    if (finding.detector !== 'ci/red') return false
    const text = JSON.stringify(finding.evidence)
    return text.includes(path) || text.includes(path.split('/').pop() ?? path)
}

export async function gateTestIntegrity(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Diff,
    finding: Finding,
): Promise<Proof> {
    const touched = diff.changes.filter(
        (c) =>
            c.status !== 'A' && (isTestFile(c.path) || SNAPSHOT.test(c.path)),
    )
    if (touched.length === 0) {
        const added = diff.changes.filter(
            (c) => c.status === 'A' && isTestFile(c.path),
        )
        return proof(
            'gate:test-integrity',
            true,
            added.length > 0 ?
                `the agent added ${plural(added.length, 'test file')} (${added.map((c) => c.path).join(', ')}) and changed no existing test or snapshot`
            :   'the agent changed no test file and no snapshot',
        )
    }
    const red: string[] = []
    const amber: string[] = []
    const snapshots = touched.filter((c) => SNAPSHOT.test(c.path))
    const tests = touched.filter((c) => !SNAPSHOT.test(c.path))
    for (const change of tests) {
        const before = await gitOut(env, dir, [
            'show',
            `${base}:${change.path}`,
        ])
        const after =
            change.status === 'D' ?
                ''
            :   await gitOut(env, dir, ['show', `:${change.path}`])
        const was = count(before)
        const now = count(after)
        const named = failingTestNamed(finding, change.path)
        if (change.status === 'D')
            (named ? amber : red).push(`deleted ${change.path}`)
        else if (now < was)
            (named ? amber : red).push(
                `${change.path} has ${plural(now, 'assertion')} instead of ${was}`,
            )
    }
    for (const change of snapshots)
        (failingTestNamed(finding, change.path) ? amber : red).push(
            `changed the snapshot ${change.path}`,
        )
    const changed = [
        tests.length > 0 ? plural(tests.length, 'test file') : '',
        snapshots.length > 0 ? plural(snapshots.length, 'snapshot') : '',
    ].filter(Boolean)
    const headline = `the agent changed ${changed.join(' and ')}`
    const level = red.length > 0 ? null : 'amber'
    const detail =
        red.length > 0 ? `${headline}: ${red.join('; ')}`
        : amber.length > 0 ?
            `${headline}: ${amber.join('; ')}, in the test this finding is about`
        :   `${headline}, with no assertion removed`
    const result = proof('gate:test-integrity', red.length === 0, detail)
    return level ? { ...result, level } : result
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

export type CiCheck = { ok: boolean; detail: string; notRun?: boolean }

export function gateDetector(
    finding: Finding,
    after: ScanResult,
    fixedKey: Key,
    ci: CiCheck | null,
): Proof {
    if (waitsForOwner(finding))
        return proof(
            'gate:detector-clean',
            true,
            'a review finding has no detector to rerun: the proof command and the other gates decide',
        )
    if (ci) {
        const result = proof('gate:detector-clean', ci.ok, ci.detail)
        return ci.notRun ? { ...result, level: 'not-run' } : result
    }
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

export function gateNoNew(
    before: ScanResult,
    after: ScanResult,
    ignore: string[] = [],
): Proof {
    const floor = SEVERITIES.indexOf('medium')
    const fresh = [...after.findings.entries()].filter(
        ([key, f]) =>
            !before.findings.has(key)
            && !ignore.includes(f.detector)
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
