import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { APPS, house, layOut } from '../tests/world.ts'

const root = resolve(import.meta.dirname, '..')

let child: ChildProcess | null = null
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, () => child?.kill('SIGTERM'))

process.env.TMPDIR = mkdtempSync(join(tmpdir(), 'maintain-dev-'))
process.on('exit', () =>
    rmSync(process.env.TMPDIR as string, { recursive: true, force: true }),
)
// Its own build: the project's ui/dist is left as it is.
const ui = join(process.env.TMPDIR, 'ui')
const built = spawnSync(
    'bun',
    ['run', '--silent', 'build:ui', '--outDir', ui, '--emptyOutDir'],
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
)
if (built.status !== 0) process.exit(built.status ?? 1)
// Lunchbox also has its page as it is online, and a last check.
const at = new Date().toISOString()
const { home } = layOut(
    house({
        apps: APPS.map((app) =>
            app.id === 'lunchbox' ?
                { ...app, picture: 'small-after-whole.png' }
            :   app,
        ),
        meta: {
            'tried:lunchbox': JSON.stringify({
                page: { at, ok: true },
                copy: { at, ok: true },
                checks: { at, ok: true },
            }),
        },
    }),
)
const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('MAINTAIN_'),
)
child = spawn(
    'bun',
    [
        resolve(root, 'src/cli.ts'),
        'start',
        '--dry-run',
        '--no-open',
        '--port',
        '0',
        ...process.argv.slice(2),
    ],
    {
        env: {
            ...Object.fromEntries(inherited),
            ...home.env,
            MAINTAIN_SAMPLE: '1',
            MAINTAIN_UI: ui,
        },
        stdio: 'inherit',
    },
)
child.on('exit', (code) => process.exit(code ?? 1))
