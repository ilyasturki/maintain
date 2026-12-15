import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FixError } from './env.ts'

const BENIGN =
    /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)|remote\.[^=]+\.(url|fetch|tagopt|pushurl)|branch\.[^=]+\.(remote|merge)|gc\.auto|user\.(name|email))=/i

export function configEntries(text: string): string[] {
    const out: string[] = []
    let section = ''
    for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (line === '' || line.startsWith('#') || line.startsWith(';'))
            continue
        const head = /^\[\s*([^\s\]"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]$/.exec(
            line,
        )
        if (head) {
            section =
                head[2] === undefined ?
                    (head[1] as string).toLowerCase()
                :   `${(head[1] as string).toLowerCase()}.${head[2]}`
            continue
        }
        const eq = line.indexOf('=')
        const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase()
        const value = eq === -1 ? 'true' : line.slice(eq + 1).trim()
        out.push(`${section ? `${section}.` : ''}${key}=${value}`)
    }
    return out
}

export const snapshotPath = (dir: string): string => `${dir}.gitconfig`

const configFile = (dir: string): string => join(dir, '.git', 'config')

export function snapshotConfig(dir: string): void {
    writeFileSync(snapshotPath(dir), readFileSync(configFile(dir), 'utf8'))
}

export function assertConfigUnchanged(dir: string): void {
    if (!existsSync(configFile(dir))) return
    const now = configEntries(readFileSync(configFile(dir), 'utf8'))
    if (!existsSync(snapshotPath(dir))) {
        const odd = now.filter((entry) => !BENIGN.test(entry))
        if (odd.length > 0)
            throw new FixError(
                `the clone's git config holds settings the tool did not write (${odd[0]?.split('=')[0]}): delete the clone ${dir} and let the tool make it again`,
            )
        snapshotConfig(dir)
        return
    }
    const known = new Set(
        configEntries(readFileSync(snapshotPath(dir), 'utf8')),
    )
    const gained = now.filter((entry) => !known.has(entry))
    if (gained.length > 0)
        throw new FixError(
            `the clone's git config gained ${gained[0]?.split('=')[0]} since the clone was made: something in the clone wrote it, so no git command runs there`,
        )
}
