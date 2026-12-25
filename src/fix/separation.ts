import type { Ctx } from '../core/ctx.ts'

// Why the app's code cannot be kept apart here: for the home page, a card and a change.
export type Separation = { now: string; waits: string }

const DOCKER =
    '--security-opt seccomp=seccomp.json --security-opt systempaths=unconfined'
const APPARMOR = '--security-opt apparmor=unconfined'

// Ubuntu's own rule for bubblewrap alone: 24.04 ships it switched off, in apparmor-profiles.
const RULE = '/etc/apparmor.d/bwrap-userns-restrict'
const ADD_RULE =
    'sudo apt install -y bubblewrap apparmor-profiles && sudo ln -sf /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/ && sudo systemctl reload apparmor'
const LOAD_RULE =
    'sudo apt install -y bubblewrap && sudo systemctl reload apparmor'

// The kernel refuses some of these files to a read (EINVAL without AppArmor).
const textOf = (ctx: Ctx, path: string): Promise<string | null> =>
    ctx.readFile(path).catch(() => null)

const inContainer = async (ctx: Ctx): Promise<boolean> =>
    (await textOf(ctx, '/.dockerenv')) !== null
    || (await textOf(ctx, '/run/.containerenv')) !== null

// The command to paste where AppArmor is what stands in the way, null elsewhere.
export async function allowCommand(ctx: Ctx): Promise<string | null> {
    const restricted = await textOf(
        ctx,
        '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
    )
    if (restricted?.trim() !== '1') return null
    return (await textOf(ctx, RULE)) === null ? ADD_RULE : LOAD_RULE
}

export async function separationTrouble(ctx: Ctx): Promise<Separation> {
    const installed = await ctx
        .exec('bwrap', ['--version'], { timeoutMs: 10_000 })
        .then((result) => result.code === 0)
        .catch(() => false)
    const contained = await inContainer(ctx)
    const command = contained ? null : await allowCommand(ctx)
    if (!installed)
        return {
            now: `install bubblewrap, which keeps the work away from your files${command ? `, with: ${command}` : ''}`,
            waits: 'bubblewrap is installed',
        }
    if (contained) {
        const armored = /docker-default|containers-default/.test(
            (await textOf(ctx, '/proc/self/attr/current')) ?? '',
        )
        return {
            now: `this container is not allowed to keep the work away from your files. Create it again from the folder of maintain, where seccomp.json is, with these options of docker run: ${DOCKER}${armored ? ` ${APPARMOR}` : ''}`,
            waits: 'its container is created again with the options it needs',
        }
    }
    return {
        now: `this computer does not let bubblewrap keep the work away from your files. ${
            command ?
                `Allow it for bubblewrap alone with: ${command}`
            :   'Turn on unprivileged user namespaces on it'
        }`,
        waits: 'this computer lets bubblewrap work',
    }
}
