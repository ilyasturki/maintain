import { setPriority } from 'node:os'
import type { Ctx } from '../core/ctx.ts'

// Children inherit the niceness; ionice covers the disk when the machine has it.
export async function lowerPriority(
    ctx: Ctx,
    pid = process.pid,
): Promise<void> {
    try {
        setPriority(pid, 10)
    } catch (error) {
        ctx.log('warn', `could not lower the priority: ${String(error)}`)
    }
    try {
        await ctx.exec('ionice', ['-c', '3', '-p', String(pid)], {
            timeoutMs: 5000,
        })
    } catch {
        // ionice is optional
    }
}
