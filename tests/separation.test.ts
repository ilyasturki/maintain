import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Ctx, realCtx } from '../src/core/ctx.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { allowCommand, separationTrouble } from '../src/fix/separation.ts'

const machine = (bwrap: boolean, files: Record<string, string> = {}): Ctx => ({
    ...realCtx({ quiet: true }),
    readFile: async (path) => files[path] ?? null,
    exec: async () => {
        if (!bwrap) throw new Error('Executable not found in $PATH: "bwrap"')
        return { code: 0, stdout: '', stderr: '' } as never
    },
})

const said = async (ctx: Ctx): Promise<string> =>
    (await separationTrouble(ctx)).now

test('only a missing bubblewrap is told to be installed', async () => {
    expect(await said(machine(false))).toStartWith('install bubblewrap')
    for (const ctx of [machine(true), machine(true, { '/.dockerenv': '' })])
        expect(await said(ctx)).not.toContain('install')
})

test('in a container the exact options are named, AppArmor’s where it holds', async () => {
    const options =
        '--security-opt seccomp=seccomp.json --security-opt systempaths=unconfined'
    expect(await said(machine(true, { '/.dockerenv': '' }))).toEndWith(options)
    expect(
        await said(
            machine(true, {
                '/.dockerenv': '',
                '/proc/self/attr/current': 'docker-default (enforce)\n',
            }),
        ),
    ).toEndWith(`${options} --security-opt apparmor=unconfined`)
})

test('a system file the kernel refuses to read is no error', async () => {
    const refusing: Ctx = {
        ...machine(true),
        readFile: async (path) => {
            if (path === '/.dockerenv') return ''
            throw new Error('EINVAL: invalid argument, read')
        },
    }
    expect(await said(refusing)).toContain('docker run')
})

const RESTRICTED = readFileSync(
    join(
        import.meta.dir,
        'fixtures/ubuntu/apparmor_restrict_unprivileged_userns',
    ),
    'utf8',
)
const SYSCTL = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
const RULE = '/etc/apparmor.d/bwrap-userns-restrict'

test('on Ubuntu one command allows bubblewrap alone, and the README gives it', async () => {
    const ubuntu = machine(true, { [SYSCTL]: RESTRICTED })
    const command = (await allowCommand(ubuntu)) as string
    expect(await said(ubuntu)).toEndWith(`bubblewrap alone with: ${command}`)
    expect(command).not.toContain('sysctl')
    expect(command).toContain(
        '/usr/share/apparmor/extra-profiles/bwrap-userns-restrict',
    )
    expect(
        readFileSync(join(import.meta.dir, '../README.md'), 'utf8'),
    ).toContain(`\n${command}\n`)
})

test('where Ubuntu’s rule is there already, it is only loaded: nothing is written over it', async () => {
    const shipped = machine(true, { [SYSCTL]: RESTRICTED, [RULE]: 'abi' })
    expect(await allowCommand(shipped)).toBe(
        'sudo apt install -y bubblewrap && sudo systemctl reload apparmor',
    )
})

test('a newcomer without bubblewrap gets the whole command at once', async () => {
    const bare = machine(false, { [SYSCTL]: RESTRICTED })
    expect(await said(bare)).toStartWith('install bubblewrap')
    expect(await said(bare)).toEndWith((await allowCommand(bare)) as string)
})

test('a computer that restricts nothing is given no command', async () => {
    expect(await allowCommand(machine(true, { [SYSCTL]: '0\n' }))).toBeNull()
    expect(await said(machine(true))).not.toContain('sudo')
})

test('in a container Ubuntu still holds back with AppArmor’s option, the host is given its command', async () => {
    const ubuntu = machine(true, { [SYSCTL]: RESTRICTED })
    const contained = machine(true, {
        '/.dockerenv': '',
        '/proc/self/attr/current': 'unconfined\n',
        [SYSCTL]: RESTRICTED,
    })
    const host = (await allowCommand(ubuntu)) as string
    const told = await said(contained)
    expect(told).toContain('--security-opt apparmor=unconfined')
    expect(told).toContain('seccomp=seccomp.json')
    expect(told).toContain('Create the container again')
    expect(told).toEndWith(`terminal of that computer: ${host}`)
    expect(await allowCommand(contained)).toBeNull()
})

test('where Ubuntu’s rule is on, the system’s bubblewrap is the one run, whatever PATH puts first', async () => {
    const onlySystemWorks = (files: Record<string, string>): Ctx => ({
        ...machine(true, files),
        exec: async (cmd) =>
            ({
                code: cmd === '/usr/bin/bwrap' ? 0 : 1,
                stdout: '',
                stderr: '',
            }) as never,
    })
    const ruled = { [SYSCTL]: RESTRICTED, [RULE]: 'profile bwrap' }
    expect(await sandboxAvailable(onlySystemWorks(ruled))).toBe(true)
    const half: Record<string, string>[] = [
        { [SYSCTL]: RESTRICTED },
        { [RULE]: 'profile bwrap' },
    ]
    for (const files of half)
        expect(await sandboxAvailable(onlySystemWorks(files))).toBe(false)
})
