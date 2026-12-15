import { type TickReport } from './types.ts'

export type DaemonOptions = {
    tick(): Promise<TickReport>
    describe(report: TickReport): string[]
    intervalMs: number
    signal: AbortSignal
    log(level: 'info' | 'warn' | 'error', line: string): void
    sleep(ms: number, signal: AbortSignal): Promise<void>
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) return resolve()
        const timer = setTimeout(done, ms)
        function done(): void {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
        }
        signal.addEventListener('abort', done)
    })
}

export async function runDaemon(options: DaemonOptions): Promise<number> {
    options.log('info', `started, one tick every ${options.intervalMs / 1000}s`)
    let ticks = 0
    while (!options.signal.aborted) {
        const started = Date.now()
        try {
            const report = await options.tick()
            ticks++
            const lines = options.describe(report)
            if (report.status !== 'locked' && lines.length > 0)
                options.log(
                    report.status === 'busy' ? 'warn' : 'info',
                    `tick ${ticks}: ${lines.join('; ')} (${Date.now() - started} ms)`,
                )
        } catch (error) {
            options.log(
                'error',
                `tick failed: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
        await options.sleep(options.intervalMs, options.signal)
    }
    options.log('info', `stopped after ${ticks} ticks`)
    return 0
}
