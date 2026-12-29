import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    renameSync,
    rmSync,
    writeFileSync,
} from '../core/disk.ts'
import { rememberSecret } from '../core/scrub.ts'
import type { AiSettings } from '../core/settings.ts'
import type { ClaudeSecrets } from './claude.ts'
import type { CodexSecrets } from './codex.ts'
import type { EngineId, EngineStatus } from './engine.ts'

const VARS = [
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CODEX_API_KEY',
    'OPENAI_API_KEY',
] as const
type Var = (typeof VARS)[number]

const held: Partial<Record<Var, string>> = {}

// Takes them out, so that no other program started from here inherits one.
export function holdSecrets(env: Record<string, string | undefined>): void {
    for (const name of VARS) {
        if (env[name]) held[name] = env[name]
        rememberSecret(env[name])
        delete env[name]
    }
}

export const ignoredKey = (): boolean =>
    held.OPENAI_API_KEY !== undefined && held.CODEX_API_KEY === undefined

type Problem = NonNullable<EngineStatus['problem']>
type Read = { value?: string; problem?: Problem }

async function fromFile(path: string | undefined): Promise<Read> {
    if (!path) return {}
    const full = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
    const found = await stat(full).catch(() => null)
    if (!found?.isFile())
        return {
            problem: {
                sentence: 'The key file named in the settings is not there.',
                command: null,
            },
        }
    if (found.mode & 0o077)
        return {
            problem: {
                sentence:
                    'Other users of this computer can read the key file, so it is not used.',
                command: `chmod 600 '${full.replaceAll("'", `'\\''`)}'`,
            },
        }
    const value = (await Bun.file(full).text()).trim()
    rememberSecret(value)
    return value ? { value } : {}
}

const secret = async (name: Var, file: string | undefined): Promise<Read> =>
    held[name] ? { value: held[name] } : fromFile(file)

const givenFile = (configDir: string, engine: EngineId): string =>
    join(configDir, 'keys', engine)

export function keepKey(
    configDir: string,
    engine: EngineId,
    key: string,
): void {
    rememberSecret(key)
    const file = givenFile(configDir, engine)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(`${file}.new`, key, { mode: 0o600 })
    chmodSync(`${file}.new`, 0o600)
    renameSync(`${file}.new`, file)
}

export const forgetKey = (configDir: string, engine: EngineId): void =>
    rmSync(givenFile(configDir, engine), { force: true })

// The page has the latest word on who pays: a key, or, left empty, the sign-in.
async function keyOf(
    engine: EngineId,
    name: Var,
    configDir: string | undefined,
    file: string | undefined,
): Promise<Read> {
    const given = configDir ? givenFile(configDir, engine) : null
    if (!given || !existsSync(given)) return secret(name, file)
    return readFileSync(given, 'utf8') === '' ? { value: '' } : fromFile(given)
}

export function keyGivenOnPage(configDir: string, id: EngineId): boolean {
    const given = givenFile(configDir, id)
    return existsSync(given) && readFileSync(given, 'utf8') !== ''
}

const BESIDE = 'maintain-sign-in-'

export const codexHome = (): string =>
    process.env.CODEX_HOME || join(homedir(), '.codex')

// `codex login` forgets the account it has before it knows the next one: with one there, it runs in a folder of its own.
export function besideCodex(): {
    home: string
    keep(): boolean
    drop(): void
} | null {
    const own = join(codexHome(), 'auth.json')
    if (!existsSync(own)) return null
    for (const left of readdirSync(codexHome()))
        if (left.startsWith(BESIDE))
            rmSync(join(codexHome(), left), { recursive: true, force: true })
    const home = mkdtempSync(join(codexHome(), BESIDE))
    return {
        home,
        keep() {
            const made = join(home, 'auth.json')
            if (!existsSync(made)) return false
            renameSync(made, own)
            return true
        },
        drop: () => rmSync(home, { recursive: true, force: true }),
    }
}

export async function claudeSecrets(
    settings: AiSettings,
    configDir?: string,
): Promise<{ secrets: ClaudeSecrets; problem: Problem | null }> {
    const key = await keyOf(
        'claude',
        'ANTHROPIC_API_KEY',
        configDir,
        settings.claude.apiKeyFile,
    )
    const token =
        key.value === '' ?
            {}
        :   await secret('CLAUDE_CODE_OAUTH_TOKEN', settings.claude.tokenFile)
    return {
        secrets: {
            ...(key.value ? { apiKey: key.value } : {}),
            ...(token.value ? { setupToken: token.value } : {}),
        },
        problem: key.problem ?? token.problem ?? null,
    }
}

export async function codexSecrets(
    settings: AiSettings,
    configDir?: string,
): Promise<{ secrets: CodexSecrets; problem: Problem | null }> {
    const key = await keyOf(
        'codex',
        'CODEX_API_KEY',
        configDir,
        settings.codex.apiKeyFile,
    )
    return {
        secrets: key.value ? { apiKey: key.value } : {},
        problem: key.problem ?? null,
    }
}
