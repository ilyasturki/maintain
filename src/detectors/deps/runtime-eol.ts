import { join } from 'node:path'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import eolTable from './eol.json' with { type: 'json' }
import { filesNamed, repoFiles } from './files.ts'
import { parseVersion, satisfiesNpm, satisfiesPython } from './version.ts'

type Runtime = 'node' | 'python' | 'go' | 'rust'
type Cycle = { cycle: string; eol: string | boolean | null }
type Pin = {
    runtime: Runtime
    file: string
    pinned: string
    matches(cycle: string): boolean
}

const DAY_MS = 86_400_000
const SIX_MONTHS_DAYS = 183
const table = eolTable as unknown as {
    takenOn: string
    products: Record<Runtime, Cycle[]>
}

export const EOL_TAKEN_ON = table.takenOn

const sample = (cycle: string): string => {
    const parts = cycle.split('.')
    while (parts.length < 3) parts.push('999')
    return parts.join('.')
}

const exactCycle =
    (pinned: string) =>
    (cycle: string): boolean => {
        const parts = parseVersion(pinned)
        const wanted = cycle.split('.').length
        return (
            parts !== null
            && parts.slice(0, wanted).join('.')
                === cycle.split('.').map(Number).join('.')
        )
    }

function nodePin(file: string, text: string): Pin | null {
    const pinned = text.trim().replace(/^v/, '')
    if (!/^\d/.test(pinned)) return null
    return {
        runtime: 'node',
        file,
        pinned,
        matches:
            /^\d+(\.\d+){0,2}$/.test(pinned) ?
                exactCycle(pinned)
            :   (c) => satisfiesNpm(sample(c), pinned),
    }
}

export function pinsOf(file: string, text: string): Pin[] {
    const name = file.split('/').pop()!
    const pins: Pin[] = []
    if (name === '.nvmrc' || name === '.node-version') {
        const pin = nodePin(file, text.split('\n')[0] ?? '')
        if (pin) pins.push(pin)
    } else if (name === 'package.json') {
        const engines = (JSON.parse(text) as { engines?: { node?: unknown } })
            .engines
        if (typeof engines?.node === 'string')
            pins.push({
                runtime: 'node',
                file,
                pinned: engines.node,
                matches: (c) => satisfiesNpm(sample(c), engines.node as string),
            })
    } else if (name === '.python-version') {
        const pinned = (text.split('\n')[0] ?? '').trim()
        if (/^\d+\.\d+/.test(pinned))
            pins.push({
                runtime: 'python',
                file,
                pinned,
                matches: exactCycle(pinned),
            })
    } else if (name === 'pyproject.toml') {
        const project = (
            Bun.TOML.parse(text) as { project?: Record<string, unknown> }
        ).project
        const spec = project?.['requires-python']
        if (typeof spec === 'string') {
            const clean = spec.replace(/\s/g, '')
            pins.push({
                runtime: 'python',
                file,
                pinned: clean,
                matches: (c) => satisfiesPython(sample(c), clean),
            })
        }
    } else if (name === 'go.mod') {
        const match = /^go\s+(\d+\.\d+)(?:\.\d+)?\s*$/m.exec(text)
        if (match)
            pins.push({
                runtime: 'go',
                file,
                pinned: match[1]!,
                matches: exactCycle(match[1]!),
            })
    } else if (name === 'rust-toolchain' || name === 'rust-toolchain.toml') {
        const channel =
            name === 'rust-toolchain.toml' ?
                ((Bun.TOML.parse(text) as { toolchain?: { channel?: string } })
                    .toolchain?.channel ?? '')
            :   (text.match(/^\s*(?:channel\s*=\s*"?)?([\w.-]+)/m)?.[1] ?? '')
        if (/^\d+\.\d+/.test(channel))
            pins.push({
                runtime: 'rust',
                file,
                pinned: channel,
                matches: exactCycle(channel),
            })
    }
    return pins
}

const PIN_FILES = [
    '.nvmrc',
    '.node-version',
    'package.json',
    '.python-version',
    'pyproject.toml',
    'go.mod',
    'rust-toolchain',
    'rust-toolchain.toml',
]

export const runtimeEol: Detector = {
    id: 'deps/runtime-eol',
    watcher: 'deps',
    title: 'Pinned runtimes are supported',
    applies: () => true,
    async run(app, ctx) {
        const files = await repoFiles(ctx, app)
        const now = ctx.now().getTime()
        const findings: RawFinding[] = []
        for (const name of PIN_FILES)
            for (const file of filesNamed(files, name)) {
                const text = await ctx.readFile(join(app.path, file))
                if (text === null) continue
                for (const pin of pinsOf(file, text)) {
                    const cycles = table.products[pin.runtime]
                    const supported = cycles.filter(
                        (c) =>
                            c.eol === null
                            || (typeof c.eol === 'string'
                                && Date.parse(c.eol) > now),
                    )
                    if (supported.some((c) => pin.matches(c.cycle))) continue
                    const hit = cycles
                        .filter((c) => pin.matches(c.cycle))
                        .at(-1)
                    if (!hit) continue
                    const dated = typeof hit.eol === 'string' ? hit.eol : null
                    const old =
                        dated === null
                        || now - Date.parse(dated) > SIX_MONTHS_DAYS * DAY_MS
                    findings.push({
                        kind: 'runtime-eol',
                        subject: `${pin.file}:${pin.runtime}`,
                        severity: old ? 'high' : 'medium',
                        title: `${pin.runtime} ${hit.cycle} is past its end of life`,
                        detail: `${pin.file} pins ${pin.runtime} ${pin.pinned}${dated ? `, which ended support on ${dated}` : ', which is no longer supported'}.`,
                        evidence: {
                            file: pin.file,
                            runtime: pin.runtime,
                            pinned: pin.pinned,
                            cycle: hit.cycle,
                            eol: dated,
                            tableTakenOn: table.takenOn,
                        },
                        fix: 'agent',
                    })
                }
            }
        return findings
    },
}
