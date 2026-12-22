import type { Ctx } from '../core/ctx.ts'

// Why the app's code cannot be kept apart here: for the home page, a card and a change.
export type Separation = { now: string; waits: string }

const DOCKER =
    '--security-opt seccomp=seccomp.json --security-opt systempaths=unconfined'
const APPARMOR = '--security-opt apparmor=unconfined'

// The kernel refuses some of these files to a read (EINVAL without AppArmor).
const textOf = (ctx: Ctx, path: string): Promise<string | null> =>
    ctx.readFile(path).catch(() => null)

const inContainer = async (ctx: Ctx): Promise<boolean> =>
    (await textOf(ctx, '/.dockerenv')) !== null
    || (await textOf(ctx, '/run/.containerenv')) !== null

export async function separationTrouble(ctx: Ctx): Promise<Separation> {
    const installed = await ctx
        .exec('bwrap', ['--version'], { timeoutMs: 10_000 })
        .then((result) => result.code === 0)
        .catch(() => false)
    if (!installed)
        return {
            now: 'install bubblewrap, which keeps the work away from your files',
            waits: 'bubblewrap is installed',
        }
    if (await inContainer(ctx)) {
        const armored = /docker-default|containers-default/.test(
            (await textOf(ctx, '/proc/self/attr/current')) ?? '',
        )
        return {
            now: `this container is not allowed to keep the work away from your files. Create it again from the folder of maintain, where seccomp.json is, with these options of docker run: ${DOCKER}${armored ? ` ${APPARMOR}` : ''}`,
            waits: 'its container is created again with the options it needs',
        }
    }
    const restricted =
        (
            await textOf(
                ctx,
                '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
            )
        )?.trim() === '1'
    return {
        now: `this computer does not let bubblewrap keep the work away from your files. ${
            restricted ?
                'Allow it with: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0'
            :   'Turn on unprivileged user namespaces on it'
        }`,
        waits: 'this computer lets bubblewrap work',
    }
}
