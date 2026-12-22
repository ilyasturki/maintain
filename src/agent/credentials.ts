import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { rememberSecret } from '../core/scrub.ts'
import type { AiSettings } from '../core/settings.ts'
import type { ClaudeSecrets } from './claude.ts'
import type { CodexSecrets } from './codex.ts'
import type { EngineStatus } from './engine.ts'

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

export async function claudeSecrets(
    settings: AiSettings,
): Promise<{ secrets: ClaudeSecrets; problem: Problem | null }> {
    const [key, token] = await Promise.all([
        secret('ANTHROPIC_API_KEY', settings.claude.apiKeyFile),
        secret('CLAUDE_CODE_OAUTH_TOKEN', settings.claude.tokenFile),
    ])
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
): Promise<{ secrets: CodexSecrets; problem: Problem | null }> {
    const key = await secret('CODEX_API_KEY', settings.codex.apiKeyFile)
    return {
        secrets: key.value ? { apiKey: key.value } : {},
        problem: key.problem ?? null,
    }
}
