import { closeSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { openSync, renameSync, rmSync, writeFileSync } from '../core/disk.ts'

export type LockInfo = {
    pid: number
    startedAt: string
    start?: string
    url?: string
}

export type LockState =
    | { state: 'free' }
    | { state: 'held'; info: LockInfo }
    | { state: 'stale'; info: LockInfo | null }

export function lockPath(home: string): string {
    return join(home, 'tick.lock')
}

export function daemonLockPath(home: string): string {
    return join(home, 'daemon.lock')
}

// Field 22 of /proc/<pid>/stat: unique per process even when a pid is reused.
export function processStart(pid: number): string | undefined {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    } catch {
        return undefined
    }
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
    startOf: (pid: number) => string | undefined = processStart,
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
        const current = info.start === undefined ? undefined : startOf(info.pid)
        const sameProcess = info.start === undefined || current === info.start
        return alive(info.pid) && sameProcess ?
                { state: 'held', info }
            :   { state: 'stale', info }
    } catch {
        return { state: 'stale', info: null }
    }
}

export type Lock = { release(): void; setUrl(url: string): void }

export function acquireLock(
    path: string,
    now: Date,
    alive: (pid: number) => boolean = pidAlive,
    pid: number = process.pid,
    startOf: (pid: number) => string | undefined = processStart,
): Lock | null {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const info: LockInfo = {
                pid,
                startedAt: now.toISOString(),
                start: startOf(pid),
            }
            const fd = openSync(path, 'wx')
            writeSync(fd, JSON.stringify(info))
            closeSync(fd)
            return {
                release() {
                    // A folder swapped meanwhile holds another program's lock.
                    const kept = readLock(path, alive, startOf)
                    if (kept.state === 'held' && kept.info.pid !== pid) return
                    rmSync(path, { force: true })
                },
                setUrl(url) {
                    writeFileSync(
                        `${path}.new`,
                        JSON.stringify({ ...info, url }),
                    )
                    renameSync(`${path}.new`, path)
                },
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            if (readLock(path, alive, startOf).state === 'held') return null
            rmSync(path, { force: true })
        }
    }
    return null
}
