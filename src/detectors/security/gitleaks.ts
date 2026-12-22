import type { Ctx } from '../../core/ctx.ts'
import { safeGit, safeGitEnv } from '../../core/git.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { SecurityConfig } from '../../core/policy.ts'
import type { App } from '../../core/registry.ts'
import { join } from 'node:path'
import {
    allowLine,
    isAllowed,
    isFixture,
    notInstalled,
    securityConfig,
    trackedFiles,
} from './common.ts'
import { sensitiveKind } from './secret-file.ts'
import {
    judge,
    matchedValue,
    redact,
    type Leak,
    type Verdict,
} from './secret-rules.ts'
import { titles } from '../titles.ts'

const ENV_FILES = String.raw`(^|/)\.env(\.[^/]*)?$`
const MAX_CONFIG_BYTES = 100_000

function escape(path: string): string {
    return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function config(ctx: Ctx, app: App): Promise<string> {
    const others = await safeGit(ctx, app.path, [
        'ls-files',
        '--others',
        '--directory',
        '-z',
    ])
    if (others.code !== 0)
        throw new Error(`git ls-files failed: ${others.stderr.trim()}`)
    const skipped = others.stdout
        .split('\0')
        .filter(Boolean)
        .toSorted()
        .map((path) => `^${escape(path)}${path.endsWith('/') ? '' : '$'}`)
    const toml = [
        '[extend]',
        'useDefault = true',
        '[allowlist]',
        `paths = [${[ENV_FILES, ...skipped].map((p) => `'''${p}'''`).join(', ')}]`,
    ].join('\n')
    if (toml.length > MAX_CONFIG_BYTES)
        throw new Error('too many untracked paths to exclude from the scan')
    return toml
}

async function leaks(ctx: Ctx, app: App, mode: 'dir' | 'git') {
    const { allow } = await securityConfig(ctx, app)
    const result = await ctx.exec(
        'gitleaks',
        [
            mode,
            '.',
            '--report-format',
            'json',
            '--report-path',
            '-',
            '--redact',
            '--no-banner',
            '--exit-code',
            '0',
        ],
        {
            cwd: app.path,
            timeoutMs: 600_000,
            env: safeGitEnv({
                extra: { GITLEAKS_CONFIG_TOML: await config(ctx, app) },
            }),
            cleanEnv: true,
        },
    )
    if (result.missing) throw new Error(notInstalled('gitleaks'))
    if (result.timedOut) throw new Error('gitleaks timed out')
    if (result.code !== 0)
        throw new Error(
            `gitleaks failed (exit ${result.code}): ${result.stderr.trim().slice(-300)}`,
        )
    const text = result.stdout.trim()
    let report: Leak[]
    try {
        report = text === '' ? [] : ((JSON.parse(text) as Leak[] | null) ?? [])
    } catch {
        throw new Error('gitleaks did not print JSON')
    }
    return report
        .map((leak) => ({ ...leak, File: leak.File.replace(/^\.\//, '') }))
        .filter((leak) => !isAllowed(leak.File, allow))
}

const WINDOW = 6

type Judged = { leak: Leak; verdict: Verdict; value: string | null }

async function judged(
    ctx: Ctx,
    app: App,
    found: Leak[],
    securityTable: SecurityConfig,
): Promise<Judged[]> {
    const tracked = found.length > 0 ? await trackedFiles(ctx, app) : []
    const lines = new Map<string, string[] | null>()
    const out: Judged[] = []
    for (const leak of found) {
        if (!lines.has(leak.File)) {
            const text = await ctx.readFile(join(app.path, leak.File))
            lines.set(leak.File, text === null ? null : text.split('\n'))
        }
        const all = lines.get(leak.File) ?? null
        const line = all?.[leak.StartLine - 1] ?? null
        const window =
            all
                ?.slice(
                    Math.max(0, leak.StartLine - 1 - WINDOW),
                    leak.StartLine + WINDOW,
                )
                .join('\n') ?? ''
        const value = matchedValue(line, leak)
        const verdict = judge({
            leak,
            line,
            window,
            value,
            tracked,
            fixture: isFixture(leak.File, securityTable),
        })
        if (verdict.severity !== null) out.push({ leak, verdict, value })
    }
    return out
}

function byFile(found: Judged[]): Map<string, Judged[]> {
    const groups = new Map<string, Judged[]>()
    for (const item of found)
        groups.set(item.leak.File, [
            ...(groups.get(item.leak.File) ?? []),
            item,
        ])
    return groups
}

function byFileAndRule(found: Leak[]): Map<string, Leak[]> {
    const groups = new Map<string, Leak[]>()
    for (const leak of found) {
        const key = `${leak.File}:${leak.RuleID}`
        groups.set(key, [...(groups.get(key) ?? []), leak])
    }
    return groups
}

export const secret: Detector = {
    id: 'security/secret',
    watcher: 'security',
    title: 'No secrets in tracked files',
    applies: () => true,
    async run(app, ctx) {
        const securityTable = await securityConfig(ctx, app)
        const found = (await leaks(ctx, app, 'dir')).filter(
            (leak) => !sensitiveKind(leak.File),
        )
        const findings: RawFinding[] = []
        for (const [file, group] of byFile(
            await judged(ctx, app, found, securityTable),
        )) {
            const ordered = group.toSorted(
                (a, b) =>
                    (a.verdict.severity === 'high' ? 0 : 1)
                        - (b.verdict.severity === 'high' ? 0 : 1)
                    || a.leak.StartLine - b.leak.StartLine,
            )
            const first = ordered[0] as Judged
            const high = first.verdict.severity === 'high'
            const lines = [
                ...new Set(group.map((i) => i.leak.StartLine)),
            ].toSorted((a, b) => a - b)
            const where = `line${lines.length > 1 ? 's' : ''} ${lines.join(', ')}`
            const match = redact(first.value)
            findings.push({
                kind: 'secret',
                subject: file,
                severity: high ? 'high' : 'info',
                title:
                    high ? titles.secretInFile(file) : titles.testSecret(file),
                detail:
                    high ?
                        `${first.leak.RuleID} matched ${match} at ${where} of ${file}. Rotate it if it is real, then remove it from the file.`
                    :   `${first.leak.RuleID} matched at ${where} of ${file}, which sits where tests, fixtures, mocks, examples or docs live, so it is probably not a real secret.`,
                evidence: {
                    rule: first.leak.RuleID,
                    judgedBy: first.verdict.rule,
                    why: first.verdict.reason,
                    description: first.leak.Description ?? '',
                    file,
                    fixture: !high,
                    allowLine: allowLine(file),
                    lines,
                    preview: match,
                },
                fix: 'manual',
            })
        }
        return findings
    },
}

export const historySecret: Detector = {
    id: 'security/history-secret',
    watcher: 'security',
    title: 'No secrets in git history',
    applies: () => true,
    async run(app, ctx) {
        const securityTable = await securityConfig(ctx, app)
        if (!securityTable.history) return []
        const findings: RawFinding[] = []
        const history = await leaks(ctx, app, 'git')
        const real = history.filter(
            (leak) =>
                judge({
                    leak,
                    line: null,
                    window: '',
                    value: null,
                    tracked: [],
                    fixture: isFixture(leak.File, securityTable),
                }).severity === 'high',
        )
        for (const [subject, group] of byFileAndRule(real)) {
            const first = group[0] as Leak
            findings.push({
                kind: 'history-secret',
                subject,
                severity: 'high',
                title: titles.pastSecret(first.File),
                detail: `gitleaks rule ${first.RuleID} matched ${first.File} in ${group.length} commit(s). Removing the file does not remove the leak: rotate the secret.`,
                evidence: {
                    rule: first.RuleID,
                    file: first.File,
                    needsRotation: true,
                    commits: group
                        .map((l) => ({
                            commit: (l.Commit ?? '').slice(0, 8),
                            line: l.StartLine,
                            date: l.Date ?? '',
                        }))
                        .toSorted((a, b) =>
                            `${a.commit}:${a.line}`.localeCompare(
                                `${b.commit}:${b.line}`,
                            ),
                        ),
                    preview: '[redacted]',
                },
                fix: 'manual',
            })
        }
        return findings
    },
}
