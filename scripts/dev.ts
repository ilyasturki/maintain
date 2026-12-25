import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { house, layOut } from '../tests/world.ts'

const root = resolve(import.meta.dirname, '..')

const built = spawnSync('bun', ['run', '--silent', 'build:ui'], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
})
if (built.status !== 0) process.exit(built.status ?? 1)

let child: ChildProcess | null = null
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, () => child?.kill('SIGTERM'))

process.env.TMPDIR = mkdtempSync(join(tmpdir(), 'maintain-dev-'))
process.on('exit', () =>
    rmSync(process.env.TMPDIR as string, { recursive: true, force: true }),
)
const { home } = layOut(house())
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
        },
        stdio: 'inherit',
    },
)
child.on('exit', (code) => process.exit(code ?? 1))
