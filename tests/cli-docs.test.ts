import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, test } from 'bun:test'
import { COMMAND_HELP } from '../src/cli/help.ts'
import { cli, makeHome } from './kit.ts'

const home = makeHome()
afterAll(() => home.cleanup())

const listed = (): string[] => {
    const text = cli(home, ['--help']).stdout
    const block = text.split('Commands:\n')[1]?.split('\nOptions:')[0] ?? ''
    return block
        .split('\n')
        .flatMap((line) => /^ {2}([a-z]+)\b/.exec(line)?.[1] ?? [])
}

test('every command in the top-level help has its own help, and the other way round', () => {
    const top = new Set(listed())
    const own = new Set(Object.keys(COMMAND_HELP))
    own.delete('version')
    expect([...top].toSorted()).toEqual([...own].toSorted())
    for (const command of top) {
        const out = cli(home, [command, '--help'])
        expect(out.code).toBe(0)
        expect(out.stdout).toContain(`maintain ${command}`)
    }
})

test('the reference command table lists every command', () => {
    const reference = readFileSync(
        join(import.meta.dirname, '../docs/reference.md'),
        'utf8',
    )
    const table = reference.slice(reference.indexOf('## Commands'))
    for (const command of Object.keys(COMMAND_HELP))
        expect(table).toMatch(
            new RegExp(`^\\| \`maintain .*\\b${command}\\b`, 'm'),
        )
})

test('the tick is described with every phase it runs', () => {
    for (const text of [
        COMMAND_HELP.run as string,
        cli(home, ['--help']).stdout,
        readFileSync(join(import.meta.dirname, '../docs/reference.md'), 'utf8'),
    ])
        for (const word of ['scan', 'production', 'fix', 'review', 'notify'])
            expect(text.toLowerCase()).toContain(word)
})

// Docker itself is not in the suite: each option here was seen to be needed in a real container.
test('the README starts the container with every option it needs', () => {
    const readme = readFileSync(
        join(import.meta.dirname, '../README.md'),
        'utf8',
    )
    const run = readme.split('\n').find((line) => line.startsWith('docker run'))
    for (const option of [
        '--init',
        '--security-opt seccomp=seccomp.json',
        '--security-opt systempaths=unconfined',
        '-v maintain-data:/data',
        '--restart unless-stopped',
    ])
        expect(run).toContain(option)
})

test('the hosting guide starts the README container, plus what Debian asks', () => {
    const runLines = (path: string) =>
        readFileSync(join(import.meta.dirname, path), 'utf8')
            .split('\n')
            .filter((line) => line.startsWith('docker run -d'))
    const [readme] = runLines('../README.md')
    const debian = readme?.replace(
        / maintain$/,
        ' --security-opt apparmor=unconfined maintain',
    )
    const guide = runLines('../docs/hosting.md').map((line) =>
        line.split(' ').sort(),
    )
    expect(guide).toEqual([
        debian!.split(' ').sort(),
        debian!.split(' ').sort(),
    ])
})
