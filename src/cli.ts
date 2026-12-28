#!/usr/bin/env bun
import { createInterface } from 'node:readline/promises'
import pkg from '../package.json' with { type: 'json' }
import { holdSecrets } from './agent/credentials.ts'
import { runCli } from './cli/run.ts'
import { withGitAccess } from './core/access.ts'
import { forTerminal, realCtx } from './core/ctx.ts'
import { configDir, homeDir } from './core/db.ts'
import { join } from 'node:path'

holdSecrets(process.env)

const code = await runCli(process.argv.slice(2), {
    env: process.env,
    ctx: withGitAccess(
        realCtx({
            cacheDir: join(homeDir(process.env), 'cache'),
            configDir: configDir(process.env),
            load:
                process.env.MAINTAIN_FAKE_MACHINE ?
                    () => ({ load1: 0, cpus: 4 })
                :   undefined,
        }),
        {
            configDir: configDir(process.env),
            env: process.env,
            home: homeDir(process.env),
        },
    ),
    out: (text) => process.stdout.write(forTerminal(text)),
    err: (text) => process.stderr.write(forTerminal(text)),
    color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
    version: pkg.version,
    sourceDir: import.meta.dir,
    columns: process.stdout.isTTY ? process.stdout.columns : undefined,
    ask:
        process.stdin.isTTY ?
            async (question, fallback) => {
                const rl = createInterface({
                    input: process.stdin,
                    output: process.stdout,
                })
                const answer = await rl.question(
                    `${question}${fallback ? ` [${fallback}]` : ''} `,
                )
                rl.close()
                return answer
            }
        :   undefined,
    confirm:
        process.stdin.isTTY ?
            async (question) => {
                const rl = createInterface({
                    input: process.stdin,
                    output: process.stdout,
                })
                const answer = await rl.question(`${question} [y/N] `)
                rl.close()
                return /^y(es)?$/i.test(answer.trim())
            }
        :   undefined,
})
process.exitCode = code
setTimeout(() => process.exit(code), 5000).unref()
