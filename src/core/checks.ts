import type { Db } from './db.ts'
import { type Finding, fingerprint, getFinding } from './finding.ts'
import { getMeta, setMeta } from './meta.ts'

export const CHECKS_DETECTOR = 'prod/checks'
export const CHECKS_KIND = 'checks-fail'
export const CHECKS_SUBJECT = 'app'

const ownKey = (appId: string): string => `own-checks:${appId}`

export const noteOwnChecks = (db: Db, appId: string, has: boolean): void =>
    setMeta(db, ownKey(appId), has ? 'yes' : 'no')

// Null until its code was read.
export function hasOwnChecks(db: Db, appId: string): boolean | null {
    const known = getMeta(db, ownKey(appId))
    return known === null ? null : known === 'yes'
}

const STARTS_RED = new Set([
    CHECKS_DETECTOR,
    'ci/red',
    'ci/update-branch-red',
    'deps/nix-hash-stale',
    'prod/start',
])

export const failsBefore = (detector: string): boolean =>
    STARTS_RED.has(detector)

export const checksId = (appId: string): string =>
    fingerprint(appId, CHECKS_DETECTOR, CHECKS_KIND, CHECKS_SUBJECT)

// The repair of the app's checks that is not online yet.
export function checksRepair(db: Db, appId: string): Finding | null {
    const found = getFinding(db, checksId(appId))
    return found && !['merged', 'resolved', 'dismissed'].includes(found.state) ?
            found
        :   null
}

export const waitsForChecks = (db: Db, finding: Finding): boolean =>
    !failsBefore(finding.detector)
    && finding.fix !== 'feature'
    && checksRepair(db, finding.appId) !== null
