import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { recordEvent } from '../core/events.ts'
import { resolveMissing, upsertDetected } from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import type { App } from '../core/registry.ts'

export const CONFIG_DETECTOR = 'hygiene/config-invalid'

// The error is recorded once per change of the file, and the finding is touched on every tick.
export async function recordConfigState(
    db: Db,
    ctx: Ctx,
    app: App,
    error: string | null,
): Promise<void> {
    const key = `config_error:${app.id}`
    const now = ctx.now()
    const known = getMeta(db, key)
    if (error === null) {
        if (known === null) return
        db.transaction(() => {
            setMeta(db, key, null)
            resolveMissing(db, app.id, CONFIG_DETECTOR, new Set(), now)
            recordEvent(db, {
                ts: now.toISOString(),
                appId: app.id,
                findingId: null,
                actor: 'daemon',
                action: 'config_valid',
            })
        })()
        return
    }
    const text = (await ctx.readFile(join(app.path, '.maintain.toml'))) ?? ''
    const digest = createHash('sha256').update(text).digest('hex')
    db.transaction(() => {
        upsertDetected(
            db,
            app.id,
            'hygiene',
            CONFIG_DETECTOR,
            {
                kind: 'config-invalid',
                subject: '.maintain.toml',
                severity: 'medium',
                title: '.maintain.toml is invalid',
                detail: error,
                evidence: { error },
                fix: 'manual',
            },
            now,
        )
        if (known === digest) return
        setMeta(db, key, digest)
        recordEvent(db, {
            ts: now.toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'daemon',
            action: 'config_invalid',
            detail: { error },
        })
    })()
}
