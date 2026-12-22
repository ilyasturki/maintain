import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentArgs } from '../src/agent/claude.ts'
import type { Hands, RunRequest } from '../src/agent/engine.ts'
import { claudeHands, codexHands, codexOwn } from '../src/agent/hands-flags.ts'
import { FIX_SCHEMA } from '../src/agent/schema.ts'
import { type Ctx, fakeCtx } from '../src/core/ctx.ts'

const hands: Hands = {
    url: 'http://127.0.0.1:5000/mcp',
    keyEnv: 'HANDS_KEY',
    key: 'very-secret',
    tools: ['run', 'read'],
}

const request: RunRequest = {
    cwd: '/desk',
    prompt: 'do it',
    schema: FIX_SCHEMA,
    access: 'shell',
    model: 'sonnet',
    budgetUsd: 1,
    timeoutMs: 1000,
    hands,
}

const after = (args: string[], flag: string): string | undefined =>
    args[args.indexOf(flag) + 1]

test('claude with hands has no tool of its own, only ours, and the key stays out of its arguments', () => {
    const args = agentArgs(request)
    expect(after(args, '--tools')).toBe('')
    expect(args.filter((arg) => arg === '--tools')).toHaveLength(1)
    expect(args).toContain('--restricted')
    expect(args).toContain('--strict-mcp-config')
    expect(after(args, '--setting-sources')).toBe('')
    expect(args).not.toContain('--safe-mode')
    expect(args.slice(args.indexOf('--allowedTools') + 1)).toEqual([
        'mcp__hands__run',
        'mcp__hands__read',
    ])
    expect(args.join(' ')).not.toContain('very-secret')
    expect(claudeHands(hands).env.HANDS_KEY).toBe('very-secret')
})

test('claude without hands keeps the closed list of file tools', () => {
    const args = agentArgs({ ...request, access: 'edit', hands: undefined })
    expect(after(args, '--tools')).toBe('Read,Edit,Write,Glob,Grep')
    expect(args).toContain('--safe-mode')
})

const codexCtx = (servers: { name: string; type: string }[]): Ctx =>
    fakeCtx({
        exec: {
            'codex debug models': {
                stdout: JSON.stringify({
                    models: [
                        { slug: 'one', apply_patch_tool_type: 'freeform' },
                    ],
                }),
            },
            'codex mcp list --json': {
                stdout: JSON.stringify(
                    servers.map(({ name, type }) => ({
                        name,
                        transport: { type },
                    })),
                ),
            },
        },
    })

const own = (servers: { name: string; type: string }[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'hands-flags-'))
    return codexOwn(codexCtx(servers), {
        bin: 'codex',
        env: {},
        cwd: dir,
        catalog: join(dir, 'models.json'),
    })
}

test('codex with hands loses its shell, its patch tool and every server set on the machine', async () => {
    const found = await own([
        { name: 'calendar', type: 'stdio' },
        { name: 'far', type: 'streamable_http' },
    ])
    const model = JSON.parse(readFileSync(found.catalog, 'utf8')).models[0]
    expect(model.apply_patch_tool_type).toBeNull()
    expect(model.supports_search_tool).toBe(false)
    const { args, env } = codexHands(hands, found)
    const line = args.join(' ')
    expect(line).toContain('--disable shell_tool')
    expect(line).toContain(
        'mcp_servers.calendar={command="false",enabled=false}',
    )
    expect(line).toMatch(/mcp_servers\.far=\{url=.*enabled=false\}/)
    expect(line).toContain('enabled_tools=["run","read"]')
    expect(line).not.toContain('very-secret')
    expect(env.HANDS_KEY).toBe('very-secret')
})

test('codex is refused a shell when one of its servers cannot be switched off', () => {
    expect(own([{ name: 'odd name', type: 'stdio' }])).rejects.toThrow(
        /cannot switch off/,
    )
})
