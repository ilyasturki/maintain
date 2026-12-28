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
    const debian = runLines('../README.md')[0]?.replace(
        '--security-opt no-new-privileges',
        '--security-opt apparmor=unconfined --security-opt no-new-privileges',
    )
    expect(runLines('../docs/hosting.md')).toEqual([debian!, debian!])
})

test('removing a hosted person copies their data off the server before anything is erased', () => {
    const guide = readFileSync(
        join(import.meta.dirname, '../docs/hosting.md'),
        'utf8',
    )
    const removal = guide.split('\n## Removal\n')[1] ?? ''
    const at = (command: RegExp) => removal.search(command)
    const saved = /-o (\S+)\n/.exec(removal)?.[1] ?? ''
    expect(saved).toEndWith('.tar.gz')
    expect(removal).toContain(`scp root@SERVER:${saved} `)
    expect(at(/^scp root@SERVER:/m)).toBeGreaterThan(at(/\/api\/export/))
    expect(at(/^tar tzf /m)).toBeGreaterThan(at(/^scp root@SERVER:/m))
    expect(at(/^docker volume rm /m)).toBeGreaterThan(at(/^tar tzf /m))
})

test('the hosting guide’s later commands work from a fresh shell and keep the server patched', () => {
    const guide = readFileSync(
        join(import.meta.dirname, '../docs/hosting.md'),
        'utf8',
    )
    const section = (name: string) =>
        guide.split(`\n## ${name}\n`)[1]?.split('\n## ')[0] ?? ''
    expect(section('Updates')).toContain('docker build --pull --no-cache ')
    expect(section('Updates')).toContain('cd /opt/maintain && docker rm -f')
    const backup = section('Backup')
    expect(backup).toContain('scp anna-backup.tgz root@SERVER:maintain-backup')
    expect(backup).toContain('cd /opt/maintain\ndocker rm -f')
    expect(section('Removal')).toContain('github.com/settings/apps')
})
