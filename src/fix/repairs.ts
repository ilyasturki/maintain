import type { FixEnv } from './env.ts'
import { isSecretFile } from '../core/secrets.ts'
import { amendTree, fileAt, putFile } from './folder.ts'
import { git } from './git.ts'
import { repairable } from './paths.ts'

export type Repair = {
    rule: string
    tree: string
    files: string[]
    detail: string
}

export type RepairRule = {
    id: string
    run(
        env: FixEnv,
        output: string,
        dir: string,
        tree: string,
    ): Promise<Repair | null>
}

const HASH =
    /specified:\s+(sha256-[A-Za-z0-9+/]+=*)[\s\S]*?got:\s+(sha256-[A-Za-z0-9+/]+=*)/

const nixHashMismatch: RepairRule = {
    id: 'nix-hash-mismatch',
    async run(env, output, dir, tree) {
        const match = HASH.exec(output)
        if (!match) return null
        const [, specified, got] = match as unknown as [string, string, string]
        const found = await git(env, dir, [
            'grep',
            '-l',
            '-z',
            '-F',
            '-e',
            specified,
            tree,
        ])
        const files = found.stdout
            .split('\0')
            .filter(Boolean)
            .map((name) => name.slice(tree.length + 1))
            .filter((file) => repairable(file) && !isSecretFile(file))
        if (files.length === 0) return null
        const mended: Record<string, string> = {}
        for (const file of files) {
            const text = (await fileAt(env, dir, tree, file)) ?? ''
            mended[file] = text.replaceAll(specified, got)
            await putFile(env, dir, file, mended[file])
        }
        return {
            rule: 'nix-hash-mismatch',
            tree: await amendTree(env, dir, tree, mended),
            files,
            detail: `${files.join(', ')}: ${specified} -> ${got}`,
        }
    },
}

export const REPAIRS: RepairRule[] = [nixHashMismatch]

export async function tryRepairs(
    env: FixEnv,
    output: string,
    dir: string,
    tree: string,
): Promise<Repair | null> {
    for (const rule of REPAIRS) {
        const repair = await rule.run(env, output, dir, tree)
        if (repair) return repair
    }
    return null
}
