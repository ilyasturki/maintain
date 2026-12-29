import { CHECKS_DETECTOR } from '../core/checks.ts'
import { closedNames } from '../detectors/security/vuln.ts'
import { isRepoPath } from '../core/inside.ts'
import type { Json } from '../core/types.ts'
import { scrub } from '../core/scrub.ts'
import { findSecret, isSecretFile, writtenSecret } from '../core/secrets.ts'
import { isTestPath } from '../detectors/security/secret-rules.ts'
import type { DiffSummary, Proof } from '../core/attempts.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Detector, Known } from '../core/detector.ts'
import {
    type Finding,
    type RawFinding,
    fingerprint,
    waitsForOwner,
} from '../core/finding.ts'
import type { FixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import { SEVERITIES } from '../core/types.ts'
import type { FixEnv } from './env.ts'
import { gitOut } from './git.ts'
import { NEVER, isLockfile, kindPaths } from './paths.ts'
import { isTestFile } from './proof.ts'

export type Change = { path: string; status: string }

export type Diff = {
    tree: string
    summary: DiffSummary
    changes: Change[]
    addedLines: Added[]
    removedLines: Added[]
}

export type Added = { path: string; text: string }

function linesOf(patch: string, sign: '+' | '-'): Added[] {
    const found: Added[] = []
    let header = false
    let path = ''
    for (const line of patch.split('\n')) {
        if (line.startsWith('diff --git ')) header = true
        else if (line.startsWith('@@')) header = false
        else if (header && line.startsWith(`${sign.repeat(3)} `))
            path = line.slice(4).replace(/^"?[ab]\/|["\t]+$/g, '')
        else if (!header && line.startsWith(sign))
            found.push({ path, text: line.slice(1) })
    }
    return found
}

export async function computeDiff(
    env: FixEnv,
    dir: string,
    base: string,
    tree: string,
): Promise<Diff> {
    const diff = async (...how: string[]): Promise<string> =>
        await gitOut(env, dir, ['diff', '--no-renames', ...how, base, tree])
    const names = (await diff('--name-status', '-z')).split('\0')
    const files = (await diff('--numstat', '-z'))
        .split('\0')
        .filter(Boolean)
        .map((line) => {
            const [added, removed, ...rest] = line.split('\t')
            return {
                path: rest.join('\t'),
                added: added === '-' ? 0 : Number(added),
                removed: removed === '-' ? 0 : Number(removed),
            }
        })
    const patch = await diff('-U0')
    const changes: Change[] = []
    for (let i = 0; i + 1 < names.length; i += 2)
        changes.push({
            status: names[i] as string,
            path: names[i + 1] as string,
        })
    return {
        tree,
        summary: {
            files,
            total: {
                added: files.reduce((n, f) => n + f.added, 0),
                removed: files.reduce((n, f) => n + f.removed, 0),
            },
        },
        changes,
        addedLines: linesOf(patch, '+'),
        removedLines: linesOf(patch, '-'),
    }
}

function globMatch(patterns: string[], path: string): boolean {
    return patterns.some((pattern) => new Bun.Glob(pattern).match(path))
}

export type PathPolicy = { allowed: string[]; deny: string[]; extra: string[] }

export function pathPolicyFor(
    finding: Finding,
    how: 'recipe' | 'agent',
    extra: string[],
): PathPolicy {
    const updates = finding.watcher === 'deps' || finding.watcher === 'security'
    if (finding.recipe && (how === 'recipe' || !updates))
        return { allowed: finding.recipe.allowedPaths, deny: [], extra }
    const row = kindPaths(finding)
    const planned = finding.recipe?.allowedPaths ?? []
    return { allowed: [...row.allow, ...planned], deny: row.deny, extra }
}

function proof(name: string, ok: boolean, detail: string, ms = 0): Proof {
    return { name, ok, detail, durationMs: ms }
}

export function gatePaths(diff: Diff, policy: PathPolicy): Proof {
    const bad: string[] = []
    for (const { path } of diff.changes) {
        const reasons: string[] = []
        if (!isRepoPath(path)) reasons.push('outside the repository')
        if (globMatch(NEVER, path)) reasons.push('a file the tool never edits')
        if (isSecretFile(path)) reasons.push('a secret file name')
        if (globMatch(policy.deny, path))
            reasons.push('not allowed for this kind')
        if (!globMatch([...policy.allowed, ...policy.extra], path))
            reasons.push('outside the allowed paths')
        if (reasons.length) bad.push(`${path} (${reasons.join(', ')})`)
    }
    return proof(
        'gate:paths',
        bad.length === 0,
        bad.length === 0 ?
            `${diff.changes.length} files, all in the allowed paths`
        :   bad.join('; '),
    )
}

export function gateSize(diff: Diff, limits: FixLimits): Proof {
    const written = diff.summary.files.filter(({ path }) => !isLockfile(path))
    const lines = written.reduce((n, f) => n + f.added + f.removed, 0)
    const bad = [
        ...(lines > limits.maxChangedLines ?
            [`${lines} changed lines, over ${limits.maxChangedLines}`]
        :   []),
        ...(written.length > limits.maxFiles ?
            [`${written.length} files, over ${limits.maxFiles}`]
        :   []),
    ]
    return proof(
        'gate:size',
        bad.length === 0,
        bad.join('; ')
            || `${written.length} files, ${lines} changed lines, lockfiles aside`,
    )
}

const SKIP =
    /\.(skip|only)\b|\b(xit|xdescribe|xtest)\(|@pytest\.mark\.skip|\bt\.Skip(Now)?\(|#\[ignore\]|\btest\.todo\b/

export function gateTests(diff: Diff): Proof {
    const deleted = diff.changes
        .filter((c) => c.status === 'D' && isTestFile(c.path))
        .map((c) => c.path)
    const skipped = diff.addedLines.filter(({ text }) => SKIP.test(text))
    const problems = [
        ...(deleted.length ?
            [`deleted test files: ${deleted.join(', ')}`]
        :   []),
        ...(skipped.length ?
            [`newly skipped or focused tests: ${skipped[0]?.text.trim()}`]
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

const CHECK_SCRIPT = /^(pre|post)?(test|check|lint|type-?check|verify|ci)\b/

const checkScripts = (text: string): string => {
    try {
        const scripts = JSON.parse(text).scripts ?? {}
        return JSON.stringify(
            Object.entries(scripts)
                .filter(([name]) => CHECK_SCRIPT.test(name))
                .toSorted(([a], [b]) => a.localeCompare(b)),
        )
    } catch {
        return ''
    }
}

const assertions = (text: string): string[] =>
    text
        .split('\n')
        .flatMap((line) => (line.search(ASSERTION) < 0 ? [] : [line.trim()]))

// A repair of the checks has them as its judge: what they say and how they are run stay as they were.
async function softened(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Diff,
): Promise<string[]> {
    const said: string[] = []
    for (const { path, status } of diff.changes) {
        const isManifest = /(^|\/)package\.json$/.test(path)
        if (status === 'A' || !(isManifest || isTestFile(path))) continue
        const read = (ref: string): Promise<string> =>
            gitOut(env, dir, ['show', `${ref}:${path}`])
        const before = await read(base)
        const after = status === 'D' ? '' : await read(diff.tree)
        if (isManifest) {
            if (checkScripts(before) !== checkScripts(after))
                said.push(`changed how the checks are run in ${path}`)
            continue
        }
        const kept = new Set(assertions(after))
        if (assertions(before).some((line) => !kept.has(line)))
            said.push(`changed what ${path} expects`)
    }
    return said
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
    const red =
        finding.detector === CHECKS_DETECTOR ?
            await softened(env, dir, base, diff)
        :   []
    if (touched.length === 0 && red.length > 0)
        return proof(
            'gate:test-integrity',
            false,
            `the agent ${red.join('; ')}`,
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
            :   await gitOut(env, dir, ['show', `${diff.tree}:${change.path}`])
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

export function gateSecrets(diff: Diff): Proof {
    for (const { path, text } of diff.addedLines) {
        const label =
            scrub(text) === text ?
                (findSecret(text)
                ?? (isTestPath(path) ? null : writtenSecret(text, path)))
            :   'a key that was given to the program'
        if (label)
            return proof(
                'gate:no-secret',
                false,
                `an added line looks like ${label}`,
            )
    }
    return proof('gate:no-secret', true, 'no secret pattern in the added lines')
}

export type Key = string

export type ScanResult = {
    findings: Map<Key, RawFinding & { detector: string }>
    errors: Map<string, string>
}

export async function scanClone(
    ctx: Ctx,
    detectors: Detector[],
    app: App,
    root: string,
    known?: Known,
): Promise<ScanResult> {
    const cloneApp: App = { ...app, path: root }
    const result: ScanResult = { findings: new Map(), errors: new Map() }
    for (const detector of detectors) {
        if (!detector.applies(cloneApp)) continue
        try {
            for (const raw of await detector.run(cloneApp, ctx, known))
                result.findings.set(
                    fingerprint(app.id, detector.id, raw.kind, raw.subject),
                    { ...raw, detector: detector.id },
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

type Listed = {
    packages?: {
        name: string
        current?: string
        target?: string
        coveredBy?: string | null
    }[]
}

// The packages of a group this change updated, even when the group is still reported for others.
function updatedNames(finding: Finding, after: Json): string[] {
    if (finding.kind === 'vuln') return closedNames(finding.evidence, after)
    if (finding.kind !== 'outdated') return []
    const left = new Map(
        (after as Listed).packages?.map((p) => [p.name, p.current]),
    )
    return ((finding.evidence as Listed).packages ?? [])
        .filter(
            (p) =>
                !p.coveredBy
                && (!left.has(p.name)
                    // Another version came out since this one was planned.
                    || (p.target !== undefined
                        && left.get(p.name) === p.target)),
        )
        .map((p) => p.name)
}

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
    const left = after.findings.get(fixedKey)
    if (left?.evidence) {
        const closed = updatedNames(finding, left.evidence)
        if (closed.length > 0)
            return proof(
                'gate:detector-clean',
                true,
                `${closed.join(', ')} updated; the rest of the group is left as it was`,
            )
    }
    const still = left !== undefined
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
