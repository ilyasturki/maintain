import { writeFile } from 'node:fs/promises'
import type { Ctx } from '../core/ctx.ts'
import type { Hands } from './engine.ts'

export const HANDS_SERVER = 'hands'
const CALL_LIMIT_S = 3600

export type HandsFlags = { args: string[]; env: Record<string, string> }

export function claudeHands(hands: Hands): HandsFlags {
    const server = {
        type: 'http',
        url: hands.url,
        headers: { Authorization: `Bearer \${${hands.keyEnv}}` },
        timeout: CALL_LIMIT_S * 1000,
    }
    return {
        // --safe-mode would also shut out the server given by --mcp-config.
        args: [
            '--tools',
            '',
            '--restricted',
            '--setting-sources',
            '',
            '--disable-slash-commands',
            '--strict-mcp-config',
            '--mcp-config',
            JSON.stringify({ mcpServers: { [HANDS_SERVER]: server } }),
            '--allowedTools',
            ...hands.tools.map((tool) => `mcp__${HANDS_SERVER}__${tool}`),
        ],
        env: {
            [hands.keyEnv]: hands.key,
            MCP_TOOL_TIMEOUT: String(CALL_LIMIT_S * 1000),
        },
    }
}

const CODEX_OFF = [
    'shell_tool',
    'unified_exec',
    'apps',
    'plugins',
    'multi_agent',
    'view_image',
    'image_generation',
    'tool_suggest',
    'browser_use',
    'computer_use',
    'goals',
    'sleep_tool',
    'hooks',
]

type CodexServer = { name: string; remote: boolean }
export type CodexOwn = { catalog: string; servers: CodexServer[] }

// codex has no switch for its patch tool nor for the servers set for the whole machine:
// the first goes through its model list, the second one by one.
export async function codexOwn(
    ctx: Ctx,
    options: {
        bin: string
        env: Record<string, string>
        cwd: string
        catalog: string
    },
): Promise<CodexOwn> {
    const json = async (args: string[]): Promise<unknown> => {
        const { code, stdout } = await ctx.exec(options.bin, args, {
            cwd: options.cwd,
            env: options.env,
            cleanEnv: true,
            timeoutMs: 30_000,
        })
        if (code !== 0) throw new Error(`codex ${args.join(' ')} failed`)
        return JSON.parse(stdout)
    }
    const [models, servers] = await Promise.all([
        json(['debug', 'models']) as Promise<{
            models: Record<string, unknown>[]
        }>,
        json(['mcp', 'list', '--json']) as Promise<
            { name: string; transport: { type: string } }[]
        >,
    ])
    const odd = servers.find(({ name }) => !/^[\w-]+$/.test(name))
    if (odd) throw new Error(`codex has a server it cannot switch off`)
    const tamed = models.models.map((model) => ({
        ...model,
        apply_patch_tool_type: null,
        supports_search_tool: false,
        experimental_supported_tools: [],
    }))
    await writeFile(options.catalog, JSON.stringify({ models: tamed }))
    return {
        catalog: options.catalog,
        servers: servers.map(({ name, transport }) => ({
            name,
            remote: transport.type !== 'stdio',
        })),
    }
}

export const serversOff = (own: CodexOwn): string[] =>
    own.servers
        .filter(({ name }) => name !== HANDS_SERVER)
        .map(
            ({ name, remote }) =>
                `mcp_servers.${name}={${remote ? 'url="http://127.0.0.1:9"' : 'command="false"'},enabled=false}`,
        )

export function codexHands(hands: Hands, own: CodexOwn): HandsFlags {
    const config = [
        'web_search="disabled"',
        'approval_policy="never"',
        'project_doc_max_bytes=0',
        `model_catalog_json=${JSON.stringify(own.catalog)}`,
        ...serversOff(own),
        `mcp_servers.${HANDS_SERVER}={url=${JSON.stringify(hands.url)},bearer_token_env_var=${JSON.stringify(hands.keyEnv)},tool_timeout_sec=${CALL_LIMIT_S},required=true,enabled_tools=${JSON.stringify(hands.tools)},default_tools_approval_mode="approve"}`,
    ]
    return {
        args: [
            '--ignore-user-config',
            '--ignore-rules',
            '--skip-git-repo-check',
            '--no-subagents',
            '-s',
            'read-only',
            ...CODEX_OFF.flatMap((feature) => ['--disable', feature]),
            ...config.flatMap((entry) => ['-c', entry]),
        ],
        env: { [hands.keyEnv]: hands.key },
    }
}
