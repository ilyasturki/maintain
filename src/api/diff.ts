import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../core/attempts.ts'
import { UserError } from '../core/errors.ts'
import { requireApp } from '../core/registry.ts'
import { getFinding } from '../core/finding.ts'
import type { QueryEnv } from './queries.ts'
import type { DiffResponse, FileDiff } from './types.ts'

const MAX_LINES_PER_FILE = 2000
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' }

export function splitPatch(text: string): FileDiff[] {
    const files: FileDiff[] = []
    for (const block of text.split(/^diff --git /m).slice(1)) {
        const lines = block.split('\n')
        const header = /^a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '')
        const path = header?.[2] ?? lines[0] ?? ''
        const start = lines.findIndex((line) => line.startsWith('@@'))
        const body =
            start >= 0 ? lines.slice(start)
            : lines.some((line) => line.startsWith('Binary files')) ?
                ['Binary file']
            :   lines.slice(1)
        if (body.at(-1) === '') body.pop()
        const added = body.filter((line) => line.startsWith('+')).length
        const removed = body.filter((line) => line.startsWith('-')).length
        const cut = body.length - MAX_LINES_PER_FILE
        files.push({
            path,
            added,
            removed,
            patch:
                cut > 0 ?
                    [
                        ...body.slice(0, MAX_LINES_PER_FILE),
                        ` … ${cut} more lines`,
                    ].join('\n')
                :   body.join('\n'),
        })
    }
    return files
}

export async function getFindingDiff(
    env: QueryEnv,
    findingId: string,
): Promise<DiffResponse> {
    const finding = getFinding(env.db, findingId)
    if (!finding) throw new UserError(`no finding ${findingId}`)
    const attempt = listAttempts(env.db, findingId).findLast(
        (a) => a.baseSha && a.headSha,
    )
    if (!attempt?.baseSha || !attempt.headSha)
        return {
            available: false,
            reason: 'No change was recorded.',
            files: [],
        }
    const app = requireApp(env.db, finding.appId)
    const dirs = [join(env.home, 'work', app.id), app.path].filter((dir) =>
        existsSync(join(dir, '.git')),
    )
    for (const dir of dirs) {
        const result = await env.ctx.exec(
            'git',
            [
                '--no-optional-locks',
                'diff',
                '--no-color',
                '--no-ext-diff',
                '-M',
                '--unified=3',
                `${attempt.baseSha}..${attempt.headSha}`,
            ],
            { cwd: dir, env: GIT_ENV, timeoutMs: 30_000 },
        )
        if (result.code === 0)
            return {
                available: true,
                reason: null,
                files: splitPatch(result.stdout),
            }
    }
    return {
        available: false,
        reason: 'The change is no longer on this machine, so it cannot be shown.',
        files: [],
    }
}
