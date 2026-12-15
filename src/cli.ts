#!/usr/bin/env bun
import pkg from '../package.json' with { type: 'json' }
import { runCli } from './cli/run.ts'
import { realCtx } from './core/ctx.ts'
import { homeDir } from './core/db.ts'
import { join } from 'node:path'

const code = await runCli(process.argv.slice(2), {
    env: process.env,
    ctx: realCtx({ cacheDir: join(homeDir(process.env), 'cache') }),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
    version: pkg.version,
    sourceDir: import.meta.dir,
})
process.exit(code)
