import type { Ctx } from '../core/ctx.ts'

// Why the app's code cannot be kept apart here: for the home page, a card and a change.
export type Separation = { now: string; waits: string }

const DOCKER =
    '--security-opt seccomp=seccomp.json --security-opt systempaths=unconfined'
const APPARMOR = '--security-opt apparmor=unconfined'

// Ubuntu's own rule for bubblewrap alone: 24.04 ships it switched off, in apparmor-profiles.
const RULE = '/etc/apparmor.d/bwrap-userns-restrict'
// 26.04 has the rule as a file of its own, with nothing to link to: a link forced over it would break it.
const ADD_RULE = `sudo apt install -y bubblewrap apparmor-profiles && { [ -e ${RULE} ] || sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict ${RULE}; } && sudo systemctl reload apparmor`
const LOAD_RULE =
    'sudo apt install -y bubblewrap && sudo systemctl reload apparmor'

// The kernel refuses some of these files to a read (EINVAL without AppArmor).
const textOf = (ctx: Ctx, path: string): Promise<string | null> =>
    ctx.readFile(path).catch(() => null)

const inContainer = async (ctx: Ctx): Promise<boolean> =>
    (await textOf(ctx, '/.dockerenv')) !== null
    || (await textOf(ctx, '/run/.containerenv')) !== null

const restricted = async (ctx: Ctx): Promise<boolean> =>
    (
        await textOf(
            ctx,
            '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
        )
    )?.trim() === '1'

// The command to paste here where AppArmor stands in the way: a container has nothing to run it with.
export async function allowCommand(ctx: Ctx): Promise<string | null> {
    if ((await inContainer(ctx)) || !(await restricted(ctx))) return null
    return (await textOf(ctx, RULE)) === null ? ADD_RULE : LOAD_RULE
}

export async function separationTrouble(ctx: Ctx): Promise<Separation> {
    const installed = await ctx
        .exec('bwrap', ['--version'], { timeoutMs: 10_000 })
        .then((result) => result.code === 0)
        .catch(() => false)
    const contained = await inContainer(ctx)
    const command = await allowCommand(ctx)
    if (!installed)
        return {
            now: `install bubblewrap, which keeps the work away from your files${command ? `, with: ${command}` : ''}`,
            waits: 'bubblewrap is installed',
        }
    if (contained) {
        const confinement = (await textOf(ctx, '/proc/self/attr/current')) ?? ''
        // Ubuntu holds unconfined programs back too: only its own rule, on the host, lets bubblewrap through.
        if (confinement.startsWith('unconfined') && (await restricted(ctx)))
            return {
                now: `this container is not allowed to keep the work away from your files: Ubuntu, on the computer that runs it, has to allow it too. Create the container again if its docker run lacks one of these options: ${DOCKER} ${APPARMOR}. Then type this in a terminal of that computer: ${ADD_RULE}`,
                waits: 'the computer that runs its container lets bubblewrap work',
            }
        const armored = /docker-default|containers-default/.test(confinement)
        return {
            now: `this container is not allowed to keep the work away from your files. Create it again from the folder of maintain, where seccomp.json is, with these options of docker run: ${DOCKER}${armored ? ` ${APPARMOR}` : ''}`,
            waits: 'its container is created again with the options it needs',
        }
    }
    // Ubuntu's rule is tied to /usr/bin/bwrap: another bubblewrap found first stays refused.
    const other =
        command
        && (
            await ctx.exec(
                'sh',
                [
                    '-c',
                    'p=$(command -v bwrap) && [ "$(readlink -f "$p")" != /usr/bin/bwrap ] && echo "$p"',
                ],
                { timeoutMs: 10_000 },
            )
        ).stdout.trim()
    if (other)
        return {
            now: `this computer does not let the bubblewrap at ${other} keep the work away from your files: Ubuntu only lets its own through. Remove that one, then type: ${command}`,
            waits: 'this computer lets bubblewrap work',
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
