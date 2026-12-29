import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
    DoneEvent,
    Engine,
    EngineEvent,
    EngineStatus,
    RunRequest,
} from '../src/agent/engine.ts'

export type StubEngine = Engine & {
    runs: RunRequest[]
    release(): void
    hold(): void
}

export const STUB_STATUS: EngineStatus = {
    engine: 'claude',
    installed: true,
    version: '1.0.0',
    signedIn: true,
    account: 'someone@example.org',
    plan: 'Max',
    billing: 'plan',
    models: ['sonnet'],
    expiresAt: null,
    problem: null,
}

const done = (ok: boolean, error: string | null): DoneEvent => ({
    type: 'done',
    ok,
    answer:
        ok ?
            {
                status: 'fixed',
                summary: 'VERSION now follows latest.txt.',
                filesChanged: ['VERSION'],
                commandsRun: [],
                touches: { money: 'no', people: 'no' },
            }
        :   null,
    costUsd: 0.1,
    tokens: { input: 10, output: 5, cached: 0 },
    sessionId: 'stub',
    denials: [],
    error,
    raw: '',
})

function editFor({ cwd, prompt }: RunRequest): void {
    if (!prompt.includes('Add search'))
        writeFileSync(join(cwd, 'VERSION'), '1.0.1\n')
    else {
        mkdirSync(join(cwd, 'src'), { recursive: true })
        writeFileSync(join(cwd, 'src', 'search.js'), 'export const n = 1\n')
    }
}

export function stubEngine(
    status: Partial<EngineStatus> = {},
    edit: (request: RunRequest) => void = editFor,
): StubEngine {
    const runs: RunRequest[] = []
    let gate = Promise.resolve()
    let open: (() => void) | null = null
    async function* run(request: RunRequest): AsyncGenerator<EngineEvent> {
        runs.push(request)
        yield { type: 'started', sessionId: 'stub' }
        await Promise.race([
            gate,
            new Promise<void>((resolve) => {
                if (request.signal?.aborted) resolve()
                request.signal?.addEventListener('abort', () => resolve())
            }),
        ])
        if (request.signal?.aborted) {
            yield done(false, 'stopped')
            return
        }
        edit(request)
        yield done(true, null)
    }
    return {
        id: 'claude',
        runs,
        run,
        status: async () => ({ ...STUB_STATUS, ...status }),
        hold() {
            gate = new Promise((resolve) => {
                open = resolve
            })
        },
        release: () => open?.(),
    }
}

export async function until(
    what: string,
    test: () => boolean | Promise<boolean>,
    tries = 1500,
): Promise<void> {
    for (let i = 0; i < tries; i++) {
        if (await test()) return
        await Bun.sleep(10)
    }
    throw new Error(`never happened: ${what}`)
}
