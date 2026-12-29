import { statfsSync } from 'node:fs'
import { join } from 'node:path'
import { claudeSecrets, codexSecrets } from '../agent/credentials.ts'
import { type AiSettings, DEFAULT_AI } from '../core/settings.ts'
import { loadGlobalSettings } from './global.ts'
import { SCHEMA_VERSION, type Db, schemaVersion } from '../core/db.ts'
import type { Ctx } from '../core/ctx.ts'
import { DryRefusal } from '../core/errors.ts'
import { getMeta } from '../core/meta.ts'
import type { HealthCheck, HealthResponse } from '../api/types.ts'
import { ConfigError } from '../core/errors.ts'
import { ownerFix, parseGlobalFull } from '../core/policy.ts'
import { sandboxAvailable } from '../fix/sandbox.ts'
import {
    allowCommand,
    inContainer,
    separationTrouble,
} from '../fix/separation.ts'
import { readLock, lockPath } from './lock.ts'

const MIN_FREE_BYTES = 1024 ** 3
const TICK_STALE_MS = 10 * 60_000

export type DoctorEnv = {
    db: Db
    ctx: Ctx
    home: string
    configDir?: string
    env: Record<string, string | undefined>
    diskFreeBytes?: () => number
}

export function ghConfigDir(env: Record<string, string | undefined>): string {
    return (
        env.GH_CONFIG_DIR
        || join(env.XDG_CONFIG_HOME || join(env.HOME ?? '~', '.config'), 'gh')
    )
}

export function claudeConfigDir(
    env: Record<string, string | undefined>,
): string {
    return env.CLAUDE_CONFIG_DIR || join(env.HOME ?? '~', '.claude')
}

type Probe = { present: boolean; code: number | null; stdout: string }

async function probe(ctx: Ctx, cmd: string, args: string[]): Promise<Probe> {
    try {
        const result = await ctx.exec(cmd, args, { timeoutMs: 15_000 })
        if (result.missing) return { present: false, code: null, stdout: '' }
        return { present: true, code: result.code, stdout: result.stdout }
    } catch (error) {
        if (error instanceof DryRefusal) throw error
        return { present: false, code: null, stdout: '' }
    }
}

function missing(
    id: string,
    label: string,
    required: boolean,
    fix: string,
): HealthCheck {
    return { id, label, ok: false, required, detail: 'not found on PATH', fix }
}

function tool(
    id: string,
    label: string,
    required: boolean,
    probeResult: Probe,
    fix: string,
): HealthCheck {
    if (!probeResult.present || probeResult.code !== 0)
        return missing(id, label, required, fix)
    return {
        id,
        label,
        ok: true,
        required,
        detail: probeResult.stdout.trim().split('\n')[0] ?? 'found',
        fix: null,
    }
}

async function aiSettings(env: DoctorEnv): Promise<AiSettings> {
    if (!env.configDir) return DEFAULT_AI
    try {
        return (await loadGlobalSettings(env.ctx, env.configDir)).ai
    } catch {
        return DEFAULT_AI
    }
}

async function claudeCheck(env: DoctorEnv): Promise<HealthCheck> {
    const base = { id: 'claude', label: 'claude', required: false }
    const version = await probe(env.ctx, 'claude', ['--version'])
    if (!version.present || version.code !== 0)
        return {
            ...base,
            ok: false,
            detail: 'not found on PATH',
            fix: 'install Claude Code and run `claude` once to log in',
        }
    const auth = await probe(env.ctx, 'claude', ['auth', 'status'])
    let loggedIn = auth.code === 0
    let method = 'subscription login'
    try {
        const parsed = JSON.parse(auth.stdout) as {
            loggedIn?: boolean
            authMethod?: string
        }
        loggedIn = parsed.loggedIn === true
        if (parsed.authMethod) method = parsed.authMethod
    } catch {
        // an older claude prints text: the exit code is the answer
    }
    const { secrets, problem } = await claudeSecrets(
        await aiSettings(env),
        env.configDir,
    )
    if (problem)
        return {
            ...base,
            ok: false,
            detail: problem.sentence,
            fix: problem.command,
        }
    const paid = (detail: string): HealthCheck => ({
        ...base,
        ok: true,
        detail,
        fix: null,
    })
    if (secrets.apiKey ?? env.env.ANTHROPIC_API_KEY)
        return paid('billing: your API key, not a subscription')
    if (secrets.setupToken)
        return paid('billing: subscription, through your setup token')
    if (!loggedIn)
        return {
            ...base,
            ok: false,
            detail: `not logged in (looked in ${claudeConfigDir(env.env)})`,
            fix: 'run `claude auth login`',
        }
    return paid(
        `logged in (${method}, read from ${claudeConfigDir(env.env)}), billing: subscription`,
    )
}

async function codexCheck(env: DoctorEnv): Promise<HealthCheck | null> {
    const base = { id: 'codex', label: 'codex', required: false }
    const version = await probe(env.ctx, 'codex', ['--version'])
    if (!version.present) return null
    const { secrets, problem } = await codexSecrets(
        await aiSettings(env),
        env.configDir,
    )
    if (problem)
        return {
            ...base,
            ok: false,
            detail: problem.sentence,
            fix: problem.command,
        }
    if (secrets.apiKey)
        return {
            ...base,
            ok: true,
            detail: 'billing: your API key, not a subscription',
            fix: null,
        }
    const auth = await probe(env.ctx, 'codex', ['login', 'status'])
    return auth.code === 0 ?
            { ...base, ok: true, detail: 'logged in', fix: null }
        :   {
                ...base,
                ok: false,
                detail: 'not logged in',
                fix: 'run `codex login`',
            }
}

function databaseCheck(db: Db): HealthCheck {
    const base = { id: 'database', label: 'database', required: true }
    try {
        const rows = db
            .query<{ integrity_check: string }, []>('PRAGMA integrity_check')
            .all()
        const result = rows.map((r) => r.integrity_check).join(', ')
        const version = schemaVersion(db)
        if (result !== 'ok')
            return {
                ...base,
                ok: false,
                detail: `integrity check failed: ${result}`,
                fix: 'restore maintain.db from a backup, or move it away to start fresh',
            }
        if (version !== SCHEMA_VERSION)
            return {
                ...base,
                ok: false,
                detail: `schema version ${version}, this build expects ${SCHEMA_VERSION}`,
                fix: 'run any maintain command with the newer build to migrate',
            }
        return {
            ...base,
            ok: true,
            detail: `integrity ok, schema version ${version}`,
            fix: null,
        }
    } catch (error) {
        return {
            ...base,
            ok: false,
            detail: String(error),
            fix: 'check that $MAINTAIN_HOME is readable and writable',
        }
    }
}

async function configCheck(env: DoctorEnv): Promise<HealthCheck | null> {
    if (!env.configDir) return null
    const file = join(env.configDir, 'config.toml')
    const base = { id: 'config', label: 'config.toml', required: true }
    const text = await env.ctx.readFile(file)
    if (text === null)
        return { ...base, ok: true, detail: 'none, defaults apply', fix: null }
    try {
        parseGlobalFull(file, text)
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        return {
            ...base,
            ok: false,
            detail: error.message,
            fix: `edit ${file}`,
        }
    }
    return { ...base, ok: true, detail: `read ${file}`, fix: null }
}

function tickCheck(env: DoctorEnv): HealthCheck {
    const base = { id: 'tick', label: 'last tick', required: false }
    const last = getMeta(env.db, 'last_tick')
    const fix =
        'keep it running: `maintain start`, or `maintain install --systemd`'
    if (!last) return { ...base, ok: false, detail: 'no tick has run yet', fix }
    const age = env.ctx.now().getTime() - Date.parse(last)
    const minutes = Math.round(age / 60_000)
    if (age > TICK_STALE_MS)
        return {
            ...base,
            ok: false,
            detail: `last tick ${minutes} min ago: it looks stopped`,
            fix: 'check `systemctl --user status maintain` and `journalctl --user -u maintain`',
        }
    return { ...base, ok: true, detail: `${minutes} min ago`, fix: null }
}

function lockCheck(env: DoctorEnv): HealthCheck {
    const base = { id: 'lock', label: 'tick lock', required: false }
    const state = readLock(lockPath(env.home))
    if (state.state === 'free')
        return { ...base, ok: true, detail: 'free', fix: null }
    if (state.state === 'held')
        return {
            ...base,
            ok: true,
            detail: `held by pid ${state.info.pid} since ${state.info.startedAt}`,
            fix: null,
        }
    return {
        ...base,
        ok: false,
        detail: `stale: left by ${state.info ? `pid ${state.info.pid}` : 'an unreadable file'}, which is gone`,
        fix: `the next tick clears it, or delete ${lockPath(env.home)}`,
    }
}

function diskCheck(env: DoctorEnv): HealthCheck {
    const base = { id: 'disk', label: 'disk space', required: false }
    let free: number
    try {
        free =
            env.diskFreeBytes ?
                env.diskFreeBytes()
            :   (() => {
                    const stat = statfsSync(env.home)
                    return stat.bavail * stat.bsize
                })()
    } catch (error) {
        return { ...base, ok: false, detail: String(error), fix: null }
    }
    const gb = (free / 1024 ** 3).toFixed(1)
    return free < MIN_FREE_BYTES ?
            {
                ...base,
                ok: false,
                detail: `${gb} GB free under ${env.home}`,
                fix: 'free some space: old clones and logs are removed after the retention',
            }
        :   { ...base, ok: true, detail: `${gb} GB free`, fix: null }
}

async function sandboxCheck(env: DoctorEnv): Promise<HealthCheck> {
    if (await sandboxAvailable(env.ctx))
        return {
            id: 'sandbox',
            label: 'sandbox',
            ok: true,
            required: false,
            detail: "active: repo code runs without network unless a recipe needs it, and cannot read your home folder, your tokens or the tool's own data",
            fix: null,
        }
    const allowed =
        env.configDir ?
            await ownerFix(env.ctx, env.configDir)
                .then((fix) => fix.allowUnsandboxed === true)
                .catch(() => false)
        :   false
    const command = allowed ? null : await allowCommand(env.ctx)
    return allowed ?
            {
                id: 'sandbox',
                label: 'sandbox',
                ok: false,
                required: false,
                detail: 'inactive, and allowUnsandboxed is on: fixes run the repo code on this machine with your files readable',
                fix: 'install bubblewrap (`bwrap`) and remove allowUnsandboxed from [fix] in config.toml',
            }
        :   {
                id: 'sandbox',
                label: 'sandbox',
                ok: false,
                required: true,
                detail: "inactive: fixing is off, since a fix runs the repo's own install and test code (scanning is unaffected)",
                fix:
                    command ? `allow bubblewrap alone with: ${command}`
                    : (await inContainer(env.ctx)) ?
                        (await separationTrouble(env.ctx)).now
                    :   'install bubblewrap (`bwrap`) and make sure it can create user namespaces, or set allowUnsandboxed = true under [fix] in config.toml',
            }
}

export async function runDoctor(env: DoctorEnv): Promise<HealthResponse> {
    const { ctx } = env
    const gh = await probe(ctx, 'gh', ['--version'])
    let unread: string | null = null
    const signedIn = await ctx.signIn?.().catch((error: unknown) => {
        unread = error instanceof Error ? error.message : String(error)
        return null
    })
    const by = signedIn?.by
    const from =
        by === 'app' ? 'its GitHub App' : `read from ${ghConfigDir(env.env)}`
    const ghAuth =
        gh.present ?
            await probe(
                ctx,
                'gh',
                by === 'app' ?
                    ['api', 'installation/repositories?per_page=1']
                :   ['auth', 'status'],
            )
        :   gh
    const checks: HealthCheck[] = [
        tool(
            'git',
            'git',
            true,
            await probe(ctx, 'git', ['--version']),
            'install git',
        ),
        unread !== null ?
            {
                id: 'gh',
                label: 'gh',
                ok: false,
                required: false,
                detail: unread,
                fix: 'correct that file, then start again',
            }
        : !gh.present || gh.code !== 0 ?
            missing('gh', 'gh', false, 'install the GitHub CLI (`gh`)')
        : ghAuth.code !== 0 ?
            {
                id: 'gh',
                label: 'gh',
                ok: false,
                required: false,
                detail:
                    by === 'app' ?
                        'installed but GitHub does not let its App in'
                    :   `installed but not logged in (looked in ${ghConfigDir(env.env)})`,
                fix:
                    by === 'app' ?
                        'connect GitHub again'
                    :   'run `gh auth login`',
            }
        :   {
                id: 'gh',
                label: 'gh',
                ok: true,
                required: false,
                detail: `${gh.stdout.split('\n')[0]}, logged in (${from})`,
                fix: null,
            },
        tool(
            'nix',
            'nix',
            false,
            await probe(ctx, 'nix', ['--version']),
            'install nix (only needed for nix flake apps)',
        ),
        tool(
            'osv-scanner',
            'osv-scanner',
            false,
            await probe(ctx, 'osv-scanner', ['--version']),
            'install osv-scanner (the nix package or the dev shell has it)',
        ),
        tool(
            'gitleaks',
            'gitleaks',
            false,
            await probe(ctx, 'gitleaks', ['version']),
            'install gitleaks (the nix package or the dev shell has it)',
        ),
        await sandboxCheck(env),
        await claudeCheck(env),
        ...(await codexCheck(env).then((c) => (c ? [c] : []))),
        ...(await configCheck(env).then((c) => (c ? [c] : []))),
        databaseCheck(env.db),
        tickCheck(env),
        lockCheck(env),
        diskCheck(env),
    ]
    return {
        ok: checks.every((c) => c.ok || !c.required),
        checks,
    }
}
