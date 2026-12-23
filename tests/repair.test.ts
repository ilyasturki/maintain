import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import { getChange } from '../src/core/changes.ts'
import { getFinding } from '../src/core/finding.ts'
import { setMeta } from '../src/core/meta.ts'
import type { Recipe } from '../src/core/recipe.ts'
import { attemptFix } from '../src/fix/index.ts'
import {
    type World,
    makeWorld,
    noLicense,
    proofNames,
    staleVersion,
} from './fixkit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const UPDATE = 'cp latest.txt VERSION'
const write = (cwd: string, name: string, text: string): void =>
    writeFileSync(join(cwd, name), text)
const lines = (n: number, file: string): string =>
    `seq ${n} > ${file} && ${UPDATE}`

async function updating(
    script: string,
    allowedPaths: string[],
    turns: Turn[] = [],
    files: Record<string, string> = {},
    kind = 'patch',
) {
    const recipe: Recipe = {
        commands: [['sh', '-c', script]],
        allowedPaths: ['VERSION', ...allowedPaths],
    }
    const w = (world = await makeWorld({
        detectors: [staleVersion(recipe, 'deterministic', kind), noLicense],
        files,
    }))
    const engine = scriptedEngine(...turns)
    if (turns.length > 0) w.env.engine = engine
    await w.scanAll()
    return { w, id: w.findingId(), engine }
}

for (const lock of [
    'package-lock.json',
    'composer.lock',
    'Gemfile.lock',
    'web/Podfile.lock',
])
    test(`a large ${lock} does not stop an update`, async () => {
        const { w, id } = await updating(
            `mkdir -p web && ${lines(3000, lock)}`,
            [lock],
        )
        const result = await attemptFix(w.env, id)
        expect(result.status).toBe('merged')
        expect(
            proofNames(w.db, id).find((p) => p.name === 'gate:size')?.ok,
        ).toBe(true)
    })

test('a change stopped for its size says so, once, and is not tried again', async () => {
    const { w, id } = await updating(lines(3000, 'notes.md'), ['notes.md'])
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect(getChange(w.db, id).failure).toBe(
        'The change was much larger than expected, so nothing was changed.',
    )
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
})

const NEEDS_NEW_CODE = {
    'test.sh':
        '#!/bin/sh\n[ "$(cat VERSION)" = 1.0.0 ] || grep -q new app.js || { echo "app.js uses the old way"; exit 1; }\necho " 3 pass"\n',
    'app.js': 'old()\n',
}

test("a major update the app's own code must follow edits that code", async () => {
    const { w, id, engine } = await updating(
        UPDATE,
        [],
        [
            ({ cwd }) => {
                write(cwd, 'app.js', 'new()\n')
                write(cwd, 'VERSION', '1.0.1\n')
                return {}
            },
        ],
        NEEDS_NEW_CODE,
        'major',
    )
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(engine.runs[0]?.prompt).toContain('app.js uses the old way')
    expect(engine.runs[0]?.prompt).toContain('svelte')
    const branch = listAttempts(w.db, id)[0]?.branch
    expect(w.repo.git('-C', w.kept(), 'show', `${branch}:app.js`)).toBe('new()')
})

test('an update that cannot be installed is handed to the AI with what went wrong', async () => {
    const { w, id, engine } = await updating(
        'echo "ERESOLVE could not resolve" && exit 1',
        [],
        [
            ({ cwd }) => {
                write(cwd, 'VERSION', '1.0.1\n')
                return {}
            },
        ],
    )
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(engine.runs[0]?.prompt).toContain('ERESOLVE could not resolve')
})

test('an AI that says it cannot is not sent to try the same again', async () => {
    const { w, id } = await updating(
        'exit 1',
        [],
        [() => ({ status: 'cannot_fix', summary: 'no way' })],
    )
    expect((await attemptFix(w.env, id)).status).toBe('agent_failed')
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
})

test('without the AI a failed update waits for it, and the next try starts from what went wrong', async () => {
    const { w, id, engine } = await updating(
        'echo "ERESOLVE could not resolve" && exit 1',
        [],
        [
            ({ cwd }) => {
                write(cwd, 'VERSION', '1.0.1\n')
                return {}
            },
        ],
    )
    setMeta(w.db, 'fix_parked_until', '2026-06-01T10:30:00.000Z')
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(engine.runs).toHaveLength(0)
    w.clock.at = new Date(w.clock.at.getTime() + 2 * 3_600_000)
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(engine.runs[0]?.prompt).toContain('the last try failed')
})

test('an update given up is tried again once a newer version changes its plan', async () => {
    const { w, id } = await updating(lines(3000, 'notes.md'), ['notes.md'])
    await attemptFix(w.env, id)
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
    w.detectors[0] = staleVersion()
    await w.scanAll()
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', attempts: 0 })
    expect(getChange(w.db, id).failure).toBeNull()
})
