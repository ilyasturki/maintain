import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from '../core/disk.ts'

export type Settings = Readonly<Record<string, string>>

export const SETTING_NAME = /^(?!(PATH|HOME|CI)$)[A-Z_][A-Z0-9_]*$/

// Beside the database, which no app and no AI can read.
const settingsFile = (home: string, appId: string): string =>
    join(home, 'settings', `${appId}.json`)

export function settingsOf(home: string, appId: string): Settings {
    try {
        return JSON.parse(
            readFileSync(settingsFile(home, appId), 'utf8'),
        ) as Settings
    } catch {
        return {}
    }
}

export function setSetting(
    home: string,
    appId: string,
    name: string,
    value: string,
): void {
    const next: Record<string, string> = { ...settingsOf(home, appId) }
    if (value) next[name] = value
    else delete next[name]
    mkdirSync(join(home, 'settings'), { recursive: true, mode: 0o700 })
    writeFileSync(settingsFile(home, appId), JSON.stringify(next), {
        mode: 0o600,
    })
}

export const dropSettings = (home: string, appId: string): void =>
    rmSync(settingsFile(home, appId), { force: true })
