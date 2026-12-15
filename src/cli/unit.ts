import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { UNIT_NAME, installUnit } from '../daemon/systemd.ts'
import type { CliIo } from './run.ts'

export function defaultUnitDir(io: CliIo): string {
    return `${io.env.XDG_CONFIG_HOME || `${io.env.HOME ?? ''}/.config`}/systemd/user`
}

export function writeUnit(
    io: CliIo,
    dir: string | undefined,
): { file: string; commands: string[] } {
    const bundled = io.sourceDir.startsWith('/$bunfs')
    const exec = io.execPath ?? process.execPath
    const execStart =
        bundled ? `${exec} daemon` : `${exec} ${io.sourceDir}/cli.ts daemon`
    return installUnit({
        dir: dir ?? defaultUnitDir(io),
        execStart,
        path: io.env.PATH ?? '/usr/bin:/bin',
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
