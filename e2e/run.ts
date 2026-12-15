import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const args = process.argv.slice(2)
const run = (command: string, argv: string[]): number =>
    spawnSync(command, argv, { cwd: root, stdio: 'inherit' }).status ?? 1

const browsersFor = process.env.MAINTAIN_PLAYWRIGHT
if (!browsersFor && !process.env.CI)
    process.exit(
        run('nix', [
            'develop',
            `${root}#e2e`,
            '--command',
            'bun',
            'e2e/run.ts',
            ...args,
        ]),
    )

if (browsersFor) {
    const pinned: string = JSON.parse(
        readFileSync(
            join(root, 'node_modules/@playwright/test/package.json'),
            'utf8',
        ),
    ).version
    if (pinned !== browsersFor) {
        console.error(
            `package.json pins @playwright/test ${pinned}, the flake's browsers are for ${browsersFor}: pin ${browsersFor}`,
        )
        process.exit(1)
    }
}

const built = run('bun', ['run', 'build:ui'])
if (built !== 0) process.exit(built)
process.exit(run('bunx', ['playwright', 'test', ...args]))
