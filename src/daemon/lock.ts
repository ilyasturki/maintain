import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'

export type LockInfo = { pid: number; startedAt: string }

export type LockState =
    | { state: 'free' }
    | { state: 'held'; info: LockInfo }
    | { state: 'stale'; info: LockInfo | null }

export function lockPath(home: string): string {
    return join(home, 'tick.lock')
}

export function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
}

export function readLock(
    path: string,
    alive: (pid: number) => boolean = pidAlive,
): LockState {
    let text: string
    try {
        text = readFileSync(path, 'utf8')
    } catch {
        return { state: 'free' }
    }
    try {
        const info = JSON.parse(text) as LockInfo
        if (typeof info.pid !== 'number') return { state: 'stale', info: null }
        return alive(info.pid) ?
                { state: 'held', info }
            :   { state: 'stale', info }
    } catch {
        return { state: 'stale', info: null }
    }
}

export type Lock = { release(): void }

export function acquireLock(
    path: string,
    now: Date,
    alive: (pid: number) => boolean = pidAlive,
    pid: number = process.pid,
): Lock | null {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = openSync(path, 'wx')
            writeSync(fd, JSON.stringify({ pid, startedAt: now.toISOString() }))
            closeSync(fd)
            return { release: () => rmSync(path, { force: true }) }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            if (readLock(path, alive).state === 'held') return null
            rmSync(path, { force: true })
        }
    }
    return null
}
