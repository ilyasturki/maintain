import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { App } from '../../core/registry.ts'
import { join } from 'node:path'
import {
    allowLine,
    isAllowed,
    isFixture,
    securityConfig,
    trackedFiles,
} from './common.ts'
import { sensitiveKind } from './secret-file.ts'

type Leak = {
    RuleID: string
    Description?: string
    File: string
    StartLine: number
    Commit?: string
    Date?: string
}

const ENV_FILES = String.raw`(^|/)\.env(\.[^/]*)?$`
const MAX_CONFIG_BYTES = 100_000

function escape(path: string): string {
    return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function config(ctx: Ctx, app: App): Promise<string> {
    const others = await ctx.exec(
        'git',
        ['ls-files', '--others', '--directory', '-z'],
        { cwd: app.path, timeoutMs: 15_000 },
    )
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
    let result
    try {
        result = await ctx.exec(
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
                env: { GITLEAKS_CONFIG_TOML: await config(ctx, app) },
            },
        )
    } catch (error) {
        throw new Error(
            `gitleaks could not run (${(error as Error).message}): install it or enter the nix dev shell`,
            { cause: error },
        )
    }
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

const PUBLISHABLE = /^(?:pk_(?:live|test)_|sb_publishable_|phc_|ca-pub-)/

async function isPublicIdentifier(
    ctx: Ctx,
    app: App,
    leak: Leak,
    tracked: string[],
): Promise<boolean> {
    const text = await ctx.readFile(join(app.path, leak.File))
    const line = text?.split('\n')[leak.StartLine - 1]
    if (!line) return false
    if (/indexnow/i.test(line)) return true
    const tokens = line.match(/[A-Za-z0-9_-]{16,}/g) ?? []
    return tokens.some(
        (token) =>
            PUBLISHABLE.test(token)
            || tracked.some((file) => file.endsWith(`${token}.txt`)),
    )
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
        const findings: RawFinding[] = []
        const securityTable = await securityConfig(ctx, app)
        const found = (await leaks(ctx, app, 'dir')).filter(
            (leak) => !sensitiveKind(leak.File),
        )
        const tracked = found.length > 0 ? await trackedFiles(ctx, app) : []
        const real: Leak[] = []
        for (const leak of found)
            if (!(await isPublicIdentifier(ctx, app, leak, tracked)))
                real.push(leak)
        for (const [subject, group] of byFileAndRule(real)) {
            const first = group[0] as Leak
            const fixture = isFixture(first.File, securityTable)
            findings.push({
                kind: 'secret',
                subject,
                severity: fixture ? 'info' : 'high',
                title:
                    fixture ?
                        `${first.File} looks like a test fixture`
                    :   `Possible secret (${first.RuleID}) in ${first.File}`,
                detail:
                    fixture ?
                        `gitleaks rule ${first.RuleID} matched in ${first.File}, which sits where test fixtures live, so it is probably not a real secret.`
                    :   `gitleaks rule ${first.RuleID} matched in ${first.File}. Rotate it if it is real, then remove it from the file.`,
                evidence: {
                    rule: first.RuleID,
                    description: first.Description ?? '',
                    file: first.File,
                    fixture,
                    allowLine: allowLine(first.File),
                    lines: group
                        .map((l) => l.StartLine)
                        .toSorted((a, b) => a - b),
                    preview: '[redacted]',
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
        if (!(await securityConfig(ctx, app)).history) return []
        const findings: RawFinding[] = []
        for (const [subject, group] of byFileAndRule(
            await leaks(ctx, app, 'git'),
        )) {
            const first = group[0] as Leak
            findings.push({
                kind: 'history-secret',
                subject,
                severity: 'high',
                title: `Secret (${first.RuleID}) in the history of ${first.File}`,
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
