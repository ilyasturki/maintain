import { expect, test } from 'bun:test'
import { type Ctx, realCtx } from '../src/core/ctx.ts'
import { separationTrouble } from '../src/fix/separation.ts'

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

test('on a computer that restricts it, the command that allows it is given', async () => {
    expect(
        await said(
            machine(true, {
                '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n',
            }),
        ),
    ).toEndWith('kernel.apparmor_restrict_unprivileged_userns=0')
})
