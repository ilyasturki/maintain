import { existsSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { UNIT_NAME, installUnit } from '../daemon/systemd.ts'
import type { CliIo } from './run.ts'

export function defaultUnitDir(io: CliIo): string {
    return `${io.env.XDG_CONFIG_HOME || `${io.env.HOME ?? ''}/.config`}/systemd/user`
}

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
export function stableExec(io: CliIo, exec: string): string {
    const onPath = whichIn(io, basename(exec))
    return onPath && sameFile(onPath, exec) ? onPath : exec
}

export function writeUnit(
    io: CliIo,
    dir: string | undefined,
): { file: string; commands: string[] } {
    const bundled = io.sourceDir.startsWith('/$bunfs')
    const exec = stableExec(io, io.execPath ?? process.execPath)
    const execStart =
        bundled ? `${exec} start` : `${exec} ${io.sourceDir}/cli.ts start`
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
