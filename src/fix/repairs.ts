import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FixEnv } from './env.ts'
import { isSecretFile } from '../core/secrets.ts'
import { git } from './git.ts'
import { repairable } from './paths.ts'

export type Repair = {
    rule: string
    files: string[]
    detail: string
}

export type RepairRule = {
    id: string
    run(env: FixEnv, output: string, cwd: string): Promise<Repair | null>
}

const HASH =
    /specified:\s+(sha256-[A-Za-z0-9+/]+=*)[\s\S]*?got:\s+(sha256-[A-Za-z0-9+/]+=*)/

const nixHashMismatch: RepairRule = {
    id: 'nix-hash-mismatch',
    async run(env, output, cwd) {
        const match = HASH.exec(output)
        if (!match) return null
        const [, specified, got] = match as unknown as [string, string, string]
        const found = await git(env, cwd, ['grep', '-l', '-F', specified])
        const files = found.stdout
            .split('\n')
            .filter(Boolean)
            .filter((file) => repairable(file) && !isSecretFile(file))
        if (files.length === 0) return null
        for (const file of files) {
            const path = join(cwd, file)
            const text = await readFile(path, 'utf8')
            await writeFile(path, text.replaceAll(specified, got))
        }
        return {
            rule: 'nix-hash-mismatch',
            files,
            detail: `${files.join(', ')}: ${specified} -> ${got}`,
        }
    },
}

export const REPAIRS: RepairRule[] = [nixHashMismatch]

export async function tryRepairs(
    env: FixEnv,
    output: string,
    cwd: string,
): Promise<Repair | null> {
    for (const rule of REPAIRS) {
        const repair = await rule.run(env, output, cwd)
        if (repair) return repair
    }
    return null
}
