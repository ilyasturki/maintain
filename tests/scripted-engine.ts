import type { Engine, EngineEvent, RunRequest } from '../src/agent/engine.ts'
import type { FixVerdict } from '../src/agent/schema.ts'
import { STUB_STATUS } from './stub-engine.ts'

export type Turn = (
    request: RunRequest,
    hand: (tool: string, input: Record<string, unknown>) => Promise<string>,
) => Partial<FixVerdict> | Promise<Partial<FixVerdict>>

export type ScriptedEngine = Engine & { runs: RunRequest[] }

export function scriptedEngine(...turns: Turn[]): ScriptedEngine {
    const runs: RunRequest[] = []
    async function* run(request: RunRequest): AsyncGenerator<EngineEvent> {
        const turn = turns[Math.min(runs.length, turns.length - 1)] as Turn
        runs.push(request)
        yield { type: 'started', sessionId: 'talk-1' }
        const hand = async (
            name: string,
            input: Record<string, unknown>,
        ): Promise<string> => {
            if (!request.hands) throw new Error('no hands were given')
            const response = await fetch(request.hands.url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    authorization: `Bearer ${request.hands.key}`,
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name, arguments: input },
                }),
            })
            const data = (await response.text())
                .split('\n')
                .findLast((line) => line.includes('"result"'))
            return (
                JSON.parse((data ?? '{}').replace(/^data: /, '')).result
                    ?.content[0].text ?? ''
            )
        }
        const answer = {
            status: 'fixed',
            summary: 'done',
            filesChanged: [],
            commandsRun: [],
            touches: { money: 'no', people: 'no' },
            ...(await turn(request, hand)),
        }
        yield {
            type: 'done',
            ok: true,
            answer,
            costUsd: 0.1,
            tokens: { input: 10, output: 5, cached: 0 },
            sessionId: 'talk-1',
            denials: [],
            error: null,
            raw: '',
        }
    }
    return { id: 'claude', runs, run, status: async () => STUB_STATUS }
}
