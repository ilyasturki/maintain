import { mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.MAINTAIN_CLAUDE_BIN ??= '/nonexistent/claude-is-never-run-by-tests'

const ALLOWED = [
    'git',
    'bun',
    'node',
    'sh',
    'bash',
    'env',
    'cp',
    'mv',
    'rm',
    'ln',
    'mkdir',
    'chmod',
    'stat',
    'cat',
    'ls',
    'touch',
    'sed',
    'grep',
    'head',
    'tail',
    'sort',
    'tr',
    'wc',
    'sleep',
    'true',
    'false',
    'printf',
    'echo',
    'date',
    'dirname',
    'basename',
    'mktemp',
    'uname',
    'id',
    'cut',
    'find',
    'xargs',
    'diff',
    'tee',
    'seq',
    'readlink',
    'realpath',
    'ionice',
    'bwrap',
    'base64',
    'mkfifo',
    'mount',
    'nohup',
    'prlimit',
    'umount',
    'unshare',
]

const bin = mkdtempSync(join(tmpdir(), 'maintain-path-'))
for (const name of ALLOWED) {
    const found = Bun.which(name)
    // The sandbox hides the home a link may pass through.
    if (found) symlinkSync(realpathSync(found), join(bin, name))
}
process.env.PATH = bin

const realFetch = globalThis.fetch
globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
            typeof input === 'string' || input instanceof URL ?
                input
            :   input.url,
        )
        if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
            throw new Error(`tests never reach the network: ${url.href}`)
        return realFetch(input, init)
    },
    realFetch,
) as typeof fetch
