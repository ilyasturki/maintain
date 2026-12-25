import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { rmSync } from '../core/disk.ts'
import { BRAND } from '../core/brand.ts'
import { UNIT_NAME, installUnit } from '../daemon/systemd.ts'
import { fromSource, isService } from './mode.ts'
import type { CliIo } from './run.ts'
import type { StartOptions } from './start.ts'

export function defaultUnitDir(io: CliIo): string {
    return `${io.env.XDG_CONFIG_HOME || `${io.env.HOME ?? ''}/.config`}/systemd/user`
}

export const PORT = 4680
export const HOST = '127.0.0.1'
export const INTERVAL_S = 60

const TOOLS = [
    'git',
    'gh',
    'nix',
    'osv-scanner',
    'gitleaks',
    'claude',
    'codex',
    'sh',
    'bun',
    'node',
    'npm',
    'pnpm',
    'cargo',
    'go',
    'uv',
    'python3',
]

const CARRIED = [
    'MAINTAIN_HOME',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'GH_CONFIG_DIR',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
]

function whichIn(io: CliIo, tool: string): string | null {
    return io.which ?
            io.which(tool)
        :   Bun.which(tool, { PATH: io.env.PATH ?? '' })
}

export function toolPath(io: CliIo): string {
    const dirs = TOOLS.map((tool) => whichIn(io, tool))
        .filter((found): found is string => found !== null)
        .map((found) => dirname(found))
    return [...new Set(dirs)].join(':') || '/usr/bin:/bin'
}

function sameFile(a: string, b: string): boolean {
    try {
        return realpathSync(a) === realpathSync(b)
    } catch {
        return false
    }
}

// A store path or build output changes on every rebuild; the name on PATH keeps pointing at the new one.
const onPath = (io: CliIo, exec: string): string | null => {
    const found = whichIn(io, basename(exec))
    return found && sameFile(found, exec) ? found : null
}

export const stableExec = (io: CliIo, exec: string): string =>
    onPath(io, exec) ?? exec

const quoted = (word: string): string =>
    /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`

// Read from the account itself: Bun gives back the variable, whatever is asked.
function accountHome(): string | null {
    const uid = String(process.getuid?.())
    try {
        const line = readFileSync('/etc/passwd', 'utf8')
            .split('\n')
            .find((each) => each.split(':')[2] === uid)
        return line?.split(':')[5] ?? null
    } catch {
        return null
    }
}

// The folders this one works in, when they are not the usual ones.
function ownFolders(env: CliIo['env']): string[] {
    const usual: Record<string, string> = {
        HOME: accountHome() ?? env.HOME ?? '',
        XDG_STATE_HOME: `${env.HOME ?? ''}/.local/state`,
        XDG_CONFIG_HOME: `${env.HOME ?? ''}/.config`,
    }
    return [
        'HOME',
        'MAINTAIN_HOME',
        'XDG_STATE_HOME',
        'XDG_CONFIG_HOME',
    ].flatMap((key) => {
        const value = env[key]
        return value && value !== usual[key] ? [`${key}=${quoted(value)}`] : []
    })
}

// What a dry run was given, so that starting for real does no more than it showed.
export function liveCommand(
    io: CliIo,
    { port, host, intervalMs, pageOnly }: StartOptions,
): string {
    return [
        ...ownFolders(io.env),
        startCommand(io, port, '--live'),
        ...(host === HOST ? [] : ['--host', quoted(host)]),
        ...(intervalMs === INTERVAL_S * 1000 ?
            []
        :   ['--interval', String(intervalMs / 1000)]),
        ...(pageOnly ? ['--page-only'] : []),
    ].join(' ')
}

export function startCommand(
    io: CliIo,
    port: number,
    as?: '--live' | '--dry-run',
): string {
    if (isService(io)) return `systemctl --user start ${BRAND}`
    if (io.env.MAINTAIN_DATA) return `docker start ${BRAND}`
    return programCommand(io, port, as)
}

// Typed while it runs, it gives a new link: starting the service again gives none.
export function signInCommand(
    io: CliIo,
    port: number,
    as?: '--live' | '--dry-run',
): string {
    if (io.env.MAINTAIN_DATA)
        return io.ctx.dry ?
                `docker restart ${BRAND} && docker logs ${BRAND}`
            :   `docker exec ${BRAND} ${BRAND} start`
    return [...ownFolders(io.env), programCommand(io, port, as)].join(' ')
}

function programCommand(
    io: CliIo,
    port: number,
    as?: '--live' | '--dry-run',
): string {
    const exec = io.execPath ?? process.execPath
    const program = onPath(io, exec) ? basename(exec) : exec
    return [
        program,
        ...(fromSource(io) ? [`${io.sourceDir}/cli.ts`] : []),
        'start',
        ...(as ? [as] : []),
        ...(port === PORT || port === 0 ? [] : ['--port', String(port)]),
    ]
        .map(quoted)
        .join(' ')
}

export function writeUnit(
    io: CliIo,
    dir: string | undefined,
): { file: string; commands: string[] } {
    const exec = stableExec(io, io.execPath ?? process.execPath)
    const execStart =
        fromSource(io) ?
            `${exec} ${io.sourceDir}/cli.ts start --live`
        :   `${exec} start`
    const env: Record<string, string> = {}
    for (const key of CARRIED) {
        const value = io.env[key]
        if (value) env[key] = value
    }
    return installUnit({
        dir: dir ?? defaultUnitDir(io),
        execStart,
        path: toolPath(io),
        env,
    })
}

export async function removeUnit(
    io: CliIo,
    dir: string | undefined,
): Promise<{ file: string; removed: boolean; stopped: boolean }> {
    const target = dir ?? defaultUnitDir(io)
    const file = join(target, UNIT_NAME)
    let stopped = false
    if (dir === undefined && existsSync(file))
        try {
            const result = await io.ctx.exec('systemctl', [
                '--user',
                'disable',
                '--now',
                UNIT_NAME,
            ])
            stopped = result.code === 0
        } catch {
            stopped = false
        }
    const removed = existsSync(file)
    if (removed) rmSync(file)
    if (removed && dir === undefined)
        await io.ctx
            .exec('systemctl', ['--user', 'daemon-reload'])
            .catch(() => null)
    return { file, removed, stopped }
}
