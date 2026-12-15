import { expect, test } from 'bun:test'
import { compareVersions } from '../src/core/semver.ts'
import { compare } from '../src/detectors/ci/bot-pr-versions.ts'
import { compareVersions as depsCompare } from '../src/detectors/deps/version.ts'
import {
    compareVersions as releaseCompare,
    parseVersion,
} from '../src/detectors/release/semver.ts'

const sign = (n: number): number => Math.sign(n)

const ORDERED = [
    '0.9.9',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1-rc.1',
    '1.0.1',
    '1.2.3-rc.1',
    '1.2.3',
    '1.9.0',
    '1.10.0',
    '2.0.0',
]

test('the one comparison puts every pre-release below its release, in semver order', () => {
    for (let i = 0; i < ORDERED.length; i++)
        for (let j = 0; j < ORDERED.length; j++)
            expect([
                ORDERED[i],
                ORDERED[j],
                compareVersions(ORDERED[i]!, ORDERED[j]!),
            ]).toEqual([ORDERED[i], ORDERED[j], sign(i - j)])
})

test('a leading v, a build suffix, a missing patch and a 4th number do not change the order', () => {
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('1.2.3+build.5', '1.2.3')).toBe(0)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('1.2.3.4', '1.2.3')).toBe(1)
    expect(compareVersions('1.0.0.Final', '1.0.0')).toBe(0)
    expect(compareVersions('^1.2.3', '1.2.4')).toBe(-1)
})

test('every copy of the comparison agrees that 1.2.3-rc.1 is below 1.2.3', () => {
    expect(depsCompare('1.2.3-rc.1', '1.2.3')).toBe(-1)
    expect(depsCompare('1.2.3', '1.2.3-rc.1')).toBe(1)
    expect(compare('1.2.3-rc.1', '1.2.3')).toBeLessThan(0)
    expect(compare('1.2.3', '1.2.3-rc.1')).toBeGreaterThan(0)
    expect(
        releaseCompare(parseVersion('1.2.3-rc.1')!, parseVersion('1.2.3')!),
    ).toBe(-1)
})

test('a post release is above its release and rc10 is above rc2', () => {
    expect(compareVersions('1.0.0.post1', '1.0.0')).toBe(1)
    expect(compareVersions('1.0.0.post2', '1.0.0.post1')).toBe(1)
    expect(compareVersions('1.0.0-rc10', '1.0.0-rc2')).toBe(1)
    expect(compareVersions('1.0.0rc2', '1.0.0')).toBe(-1)
})
