import { join } from 'node:path'
import { ConfigError, UsageError } from '../core/errors.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import type { CliIo } from './run.ts'

// `look` reads a copy of the state and may still ask the outside, as a reading command does.
export type Mode = 'live' | 'dry' | 'look'

const READS = new Set([
    'apps',
    'status',
    'today',
    'findings',
    'show',
    'attempts',
    'log',
    'due',
    'watchers',
    'reviews',
    'doctor',
])

type Asked = {
    args: readonly string[]
    flags: ReadonlyMap<string, string | true>
}

// What is not named here is taken as changing something.
function onlyReads(command: string, { args: [sub], flags }: Asked): boolean {
    if (READS.has(command)) return true
    if (command === 'digest') return flags.has('print')
    if (command === 'prod') return sub === 'list' || sub === 'check'
    if (command === 'jobs' && (!sub || sub === 'list' || sub === 'lint'))
        return true
    // Here `--dry-run` prints a plan and has always done nothing else.
    return (
        flags.has('dry-run')
        && (command === 'fix'
            || command === 'review'
            || (command === 'jobs' && sub === 'run'))
    )
}

export const fromSource = (io: Pick<CliIo, 'sourceDir'>): boolean =>
    !io.sourceDir.startsWith('/$bunfs')

export const isService = (io: Pick<CliIo, 'env'>): boolean =>
    io.env.SYSTEMD_EXEC_PID === String(process.pid)

export async function alwaysDry(
    io: CliIo,
    configDir: string,
): Promise<boolean> {
    try {
        return (await loadGlobalSettings(io.ctx, configDir)).dryRun
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        // A file that cannot be read whole still may not start for real by mistake.
        const text = await io.ctx.readFile(join(configDir, 'config.toml'))
        if (/dry[-_]?run/i.test(text ?? '')) throw error
        return false
    }
}

export async function modeOf(
    io: CliIo,
    configDir: string,
    command: string,
    asked: Asked,
): Promise<Mode> {
    const live = asked.flags.has('live')
    const dry = asked.flags.has('dry-run')
    if (live && dry)
        throw new UsageError('--live and --dry-run contradict each other')
    if (live) return 'live'
    const always = await alwaysDry(io, configDir)
    if (onlyReads(command, asked))
        return dry || always || fromSource(io) ? 'look' : 'live'
    if (dry || always) return 'dry'
    return fromSource(io) && !isService(io) ? 'dry' : 'live'
}
