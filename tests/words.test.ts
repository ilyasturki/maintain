import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPlain, whyOf } from '../src/api/sentences.ts'
import type { ChangeRow } from '../src/core/changes.ts'
import type { Finding } from '../src/core/finding.ts'
import { titles } from '../src/detectors/titles.ts'

const FORBIDDEN =
    /\b(branch(es)?|pull requests?|merg\w*|commit\w*|lockfiles?|CI|test suites?|findings?|watchers?|detectors?|tiers?|polic\w+|sandbox\w*|repositor\w+)\b|\w\/\w/i

const SAMPLES: {
    [K in keyof typeof titles]: Parameters<(typeof titles)[K]>[]
} = {
    updates: [[1], [11]],
    newVersion: [['express', '5.0.1']],
    newVersions: [[3]],
    vulnerable: [[['lodash']], [['lodash', 'astro']]],
    unmaintained: [[['minimist']], [['minimist', 'request']]],
    vulnerableMajor: [[['astro']], [['astro', 'vite']]],
    secretInFile: [['src/server/config.ts']],
    testSecret: [['tests/fixtures/tls/site.key']],
    secretFile: [['deploy/.env']],
    pastSecret: [['src/server/config.ts']],
    publishingRisk: [[]],
    outsideSteps: [[]],
    noVersionRecord: [[]],
    versionRecordOld: [[]],
    oldTool: [['nixpkgs', 200]],
    oldToolParts: [['nixpkgs']],
    buildWouldFail: [[]],
    unsupported: [['node', '16']],
    checksFailing: [[]],
    checksRetiring: [[]],
    checksUnreliable: [[]],
    nothingChecks: [[]],
    checksSilent: [[30]],
    updatesStuck: [[3]],
    updateReady: [[['ms']], [['react', 'react-dom']]],
    updateHeld: [[]],
    updateFailing: [[]],
    updateDead: [
        [['react to 19.0.0'], 3],
        [[], 3],
    ],
    changeWaiting: [[30]],
}

test.each(Object.keys(titles) as (keyof typeof titles)[])(
    'the title %s is one plain sentence about the app',
    (name) => {
        for (const given of SAMPLES[name]) {
            const said = (titles[name] as (...a: unknown[]) => string)(...given)
            expect(said).not.toMatch(FORBIDDEN)
            expect(isPlain(said)).toBe(true)
            expect(said).not.toContain('\n')
        }
    },
)

test('the detectors kept in view word every problem with those titles', () => {
    const root = join(import.meta.dir, '../src/detectors')
    const files = [...new Bun.Glob('{security,deps,ci}/**/*.ts').scanSync(root)]
    const own = files.flatMap((file) => {
        const source = readFileSync(join(root, file), 'utf8')
        // A detector's own name follows its watcher; every other title is a problem's.
        return [
            ...source.matchAll(
                /^(?![^\n]*watcher:)([^\n]*)\n\s+title:([\s\S]{0,120})/gm,
            ),
        ]
            .filter(
                ([, before, after]) =>
                    !before!.includes('watcher')
                    && /^\s*(['`]|[^,]*\?\s*['`])/.test(after!),
            )
            .map(([, , after]) => `${file}: ${after!.split('\n')[0]}`)
    })
    expect(files.length).toBeGreaterThan(15)
    expect(own).toEqual([])
})

const reason = (watcher: string, detector: string, detail: string): string =>
    whyOf(
        { watcher, detector, kind: 'x', fix: 'agent', detail } as Finding,
        { why: null, asked: null } as ChangeRow,
        'planned',
    )

test('the reason under a change names no file and fits the change', () => {
    expect(
        reason(
            'security',
            'security/vuln',
            'bun.lock locks 1 package with known security problems.',
        ),
    ).not.toContain('lock')
    expect(reason('ci', 'ci/missing', 'No workflow runs the tests.')).toContain(
        'Today, a change that breaks the app',
    )
})
