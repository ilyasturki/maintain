import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, cp, rm } from '../core/disk.ts'
import { openDatabase } from '../core/sqlite.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { summaryAt } from '../notify/phase.ts'
import { workAhead } from './home.ts'
import type { Idle } from './product.ts'
import type { QueryEnv } from './queries.ts'
import { PERSON_KEY, PUSH_KEY } from '../notify/person.ts'
import { listening, nextMorning } from '../notify/reach.ts'
import { isGloballyPaused } from '../core/meta.ts'

export async function idleOf(env: QueryEnv): Promise<Idle> {
    const ahead = await workAhead(env)
    const settings = await loadGlobalSettings(env.ctx, env.configDir)
    const summary = summaryAt(env.db, settings, env.ctx.now())
    const { busy } = ahead
    const morning =
        listening(env, settings) && !isGloballyPaused(env.db) ?
            nextMorning(env)
        :   null
    const nextAt =
        [ahead.nextAt, summary, morning]
            .filter((at): at is string => at !== null)
            .toSorted()[0] ?? null
    return {
        idle:
            !busy && (!nextAt || Date.parse(nextAt) > env.ctx.now().getTime()),
        nextWorkAt: nextAt,
    }
}

// Clones are fetched again from their address, and no sign-in of any kind is included.
export async function exportData(env: QueryEnv): Promise<Uint8Array> {
    const staging = mkdtempSync(join(tmpdir(), 'maintain-export-'))
    try {
        const data = join(staging, 'data')
        mkdirSync(data)
        const copy = (from: string, to: string) =>
            cp(from, join(data, to), { recursive: true }).catch(
                (error: NodeJS.ErrnoException) => {
                    if (error.code !== 'ENOENT') throw error
                },
            )
        await copy(join(env.home, 'pictures'), 'pictures')
        await copy(join(env.configDir, 'config.toml'), 'config/config.toml')
        await copy(join(env.configDir, 'jobs'), 'config/jobs')
        const snapshot = join(data, 'maintain.db')
        env.db.query('VACUUM INTO ?').run(snapshot)
        const db = openDatabase(snapshot)
        db.query(
            "DELETE FROM meta WHERE key IN ('web_sessions', ?, ?) OR key GLOB 'github_*'",
        ).run(PUSH_KEY, PERSON_KEY)
        db.close()
        const files: Record<string, Uint8Array> = {}
        for (const path of new Bun.Glob('**').scanSync({
            cwd: data,
            dot: true,
        }))
            files[path] = await readFile(join(data, path))
        return await new Bun.Archive(files, { compress: 'gzip' }).bytes()
    } finally {
        await rm(staging, { recursive: true, force: true })
    }
}
