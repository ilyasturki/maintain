import { closeSync, readFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { mkdirSync, openSync, unlinkSync } from '../core/disk.ts'

type LockInfo = { pid: number; startedAt: string; procStart: string | null }

export type Lock = { release(): void }

function procStart(pid: number): string | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
    } catch {
        return null
    }
}

function alive(info: LockInfo): boolean {
    try {
        process.kill(info.pid, 0)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false
    }
    const current = procStart(info.pid)
    return !(info.procStart && current && info.procStart !== current)
}

function read(path: string): LockInfo | null {
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as LockInfo
    } catch {
        return null
    }
}

export function acquireLock(path: string, now: Date): Lock | null {
    mkdirSync(dirname(path), { recursive: true })
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = openSync(path, 'wx')
            const info: LockInfo = {
                pid: process.pid,
                startedAt: now.toISOString(),
                procStart: procStart(process.pid),
            }
            writeSync(fd, JSON.stringify(info))
            closeSync(fd)
            return {
                release() {
                    try {
                        unlinkSync(path)
                    } catch {}
                },
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            const held = read(path)
            if (held && alive(held)) return null
            try {
                unlinkSync(path)
            } catch {}
        }
    }
    return null
}

export function isLocked(path: string): boolean {
    const held = read(path)
    return held !== null && alive(held)
}
