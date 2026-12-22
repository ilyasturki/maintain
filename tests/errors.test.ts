import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMAND_HELP } from '../src/cli/help.ts'
import { cli, makeHome, makeRepo, seed } from './kit.ts'

const COMMANDS = [
    'add',
    'apps',
    'remove',
    'scan',
    'status',
    'today',
    'findings',
    'show',
    'dismiss',
    'reopen',
    'approve',
    'reject',
    'undo',
    'fix',
    'attempts',
    'pause',
    'resume',
    'log',
    'start',
    'serve',
    'run',
    'due',
    'daemon',
    'install',
    'discover',
    'tier',
    'prod',
    'init',
    'uninstall',
    'mode',
    'watchers',
    'digest',
    'doctor',
    'review',
    'reviews',
]

test('every command prints its own help, with the valid values of its options', () => {
    const home = makeHome()
    try {
        for (const command of COMMANDS) {
            expect(COMMAND_HELP[command], command).toBeDefined()
            const out = cli(home, [command, '--help'])
            expect(out.code).toBe(0)
            expect(out.stdout).toContain(`maintain ${command}`)
        }
        expect(cli(home, ['prod', '--help']).stdout).toContain('package|sha')
        expect(cli(home, ['review', '--help']).stdout).toContain(
            'security, health, ideas',
        )
        expect(cli(home, ['scan', '--help']).stdout).toContain('security')
        expect(cli(home, ['mode', '--help']).stdout).toContain('propose')
    } finally {
        home.cleanup()
    }
})

test('review --dry-run reads the registered path, makes no clone and prints no stack', () => {
    const home = makeHome()
    const repo = makeRepo({
        files: { 'README.md': '# shop', 'package.json': '{}' },
    })
    try {
        expect(cli(home, ['add', repo.path]).code).toBe(0)
        const out = cli(home, [
            'review',
            'work',
            '--kind',
            'health',
            '--dry-run',
        ])
        expect(out.code).toBe(0)
        expect(out.stdout).toContain('# Dossier')
        expect(
            existsSync(join(home.env.MAINTAIN_HOME as string, 'review')),
        ).toBe(false)
        expect(out.stderr).toBe('')
    } finally {
        repo.cleanup()
        home.cleanup()
    }
})

test('review --dry-run on a path that is gone says so in one line', () => {
    const home = makeHome()
    try {
        seed(home, { apps: [{ id: 'ghost', path: '/nonexistent/ghost' }] })
        const out = cli(home, ['review', 'ghost', '--dry-run'])
        expect(out.code).toBe(1)
        expect(out.stderr).toContain('cannot read /nonexistent/ghost')
        expect(out.stderr).not.toMatch(/\n\s+at /)
    } finally {
        home.cleanup()
    }
})

test('an unexpected failure prints a message and a hint, and the trace only with MAINTAIN_DEBUG=1', () => {
    const home = makeHome()
    try {
        const blocked = join(home.path, 'file')
        writeFileSync(blocked, 'not a directory')
        home.env.MAINTAIN_HOME = join(blocked, 'state')
        const plain = cli(home, ['apps'])
        expect(plain.code).toBe(1)
        expect(plain.stderr).toContain('MAINTAIN_DEBUG=1')
        expect(plain.stderr).not.toMatch(/\n\s+at /)
        home.env.MAINTAIN_DEBUG = '1'
        const debug = cli(home, ['apps'])
        expect(debug.code).toBe(1)
        expect(debug.stderr).toMatch(/\n\s+at /)
    } finally {
        home.cleanup()
    }
})
