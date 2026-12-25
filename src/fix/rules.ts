import type { Proof } from '../core/attempts.ts'
import type { MovedPackage } from '../core/yes.ts'
import {
    type PackageChange,
    type Versions,
    diffVersions,
    isDependencyFile,
    readVersions,
    wentBack,
} from '../detectors/ci/bot-pr-versions.ts'
import type { FixEnv } from './env.ts'
import type { Diff } from './gates.ts'
import { git } from './git.ts'

const TOUCH = 'touch|change|edit|modify|alter|update|rewrite|rename|move'
const REMOVE = 'remove|delete|drop'
const VERB = `(?:${TOUCH}|${REMOVE})\\b`
// The verb must be the forbidden one: "do not add comments when you edit src/" protects nothing.
const FORBIDDEN = new RegExp(
    `\\b(?:never|do not|don['’]t|must not|mustn['’]t|no(?:\\s?(?:one|body)\\s+\\w+)?)[\\s,]+(?:(?:ever|\\w+ly)[\\s,]+)*(${VERB}(?:(?:\\s*,\\s*|\\s+(?:or|and|nor)\\s+(?:ever\\s+)?)${VERB})*)`,
    'gi',
)
const PATH =
    /^(?:[\w@.*-]*(?:\/[\w@.*[\]-]+)+\/?|[\w-]+\/|\.?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,6})$/i
const PLACE = /\b(?:folder|directory|file)\b/i

function covers(rule: string, path: string): boolean {
    const wanted = rule.replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
    const given = path.toLowerCase()
    if (wanted.includes('*'))
        return [wanted, `**/${wanted}`].some((glob) =>
            new Bun.Glob(glob).match(given),
        )
    return `/${given}/`.includes(`/${wanted}/`)
}

const GROUPS = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
]

function packagesIn(path: string, text: string): string[] {
    if (path.endsWith('package.json')) {
        try {
            const pkg = JSON.parse(text) as Record<string, unknown>
            return GROUPS.flatMap((group) =>
                Object.keys((pkg[group] as object | undefined) ?? {}),
            )
        } catch {
            return []
        }
    }
    return text
        .split('\n')
        .flatMap(
            (line) =>
                /^\s*(?:require\s+)?([A-Za-z][\w./-]*)\s*(?:[=<>~!^[;]|v\d|$)/.exec(
                    line,
                )?.[1] ?? [],
        )
}

const LISTS = /(^|\/)(?:package\.json|requirements[^/]*\.txt|go\.mod)$/

async function newPackages(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<string[]> {
    const added: string[] = []
    for (const { path } of diff.changes.filter((c) => LISTS.test(c.path))) {
        const at = async (ref: string): Promise<string[]> => {
            const shown = await git(env, dir, ['show', `${ref}:${path}`])
            return shown.code === 0 ? packagesIn(path, shown.stdout) : []
        }
        const before = new Set(await at(base))
        added.push(...(await at(diff.tree)).filter((name) => !before.has(name)))
    }
    return added
}

const ASIDE =
    /^(?:never|ever|do|not|don['’]t|must|mustn['’]t|no|one|body|nobody|should|may|please|the|a|an|any|anything|all|of|in|inside|under|to|or|and|nor|is|are|be|my|our|your|app|files?|folders?|director(?:y|ies)|touch(?:ed)?|changed?|edit|modify|alter|updated?|rewrite|rename|moved?|removed?|deleted?|drop)$/i

const wordsOf = (sentence: string): string[] =>
    sentence
        .split(/[\s,;:]+/)
        .map((word) => word.replace(/^["'`(]+|["'`).!?]+$/g, ''))
        .filter(Boolean)

// What a rule bans when it is one plain ban and nothing else: any other wording is for a reading.
function plainBan(rule: string): { verbs: string; on: string[] } | null {
    const said = rule
        .split(/(?<=[.;!?])\s+|\n+/)
        .filter((part) => /\w/.test(part))
    const verbs = [...rule.matchAll(FORBIDDEN)].map((found) => found[1]).join()
    if (said.length !== 1 || !verbs) return null
    return { verbs, on: wordsOf(rule).filter((word) => !ASIDE.test(word)) }
}

const TOUCHES = new RegExp(`\\b(?:${TOUCH})\\b`, 'i')
const EDITS = /\b(?:touch|change|edit|modify|alter|update|rewrite)\b/i

// The building blocks a rule forbids to move in so many words.
export function namedBy(rule: string, names: readonly string[]): string[] {
    const ban = plainBan(rule)
    if (!ban || !TOUCHES.test(ban.verbs)) return []
    const words = new Set(
        ban.on
            .filter(
                (word) =>
                    !/^(?:packages?|librar(?:y|ies)|versions?)$/i.test(word),
            )
            .map((word) => word.toLowerCase()),
    )
    const named = names.filter((name) => words.has(name.toLowerCase()))
    const known = new Set(named.map((name) => name.toLowerCase()))
    return known.size === words.size ? named : []
}

function fileBan(rule: string): { path: string; edits: boolean } | null {
    const ban = plainBan(rule)
    const [path, ...others] = ban?.on ?? []
    if (!ban || !path || others.length > 0) return null
    return PATH.test(path) || PLACE.test(rule) ?
            { path, edits: EDITS.test(ban.verbs) }
        :   null
}

const NEW = /^(?:new|add(?:ing)?|install(?:ing)?|more|extra)$/i
const PACKAGE = /^(?:dependenc(?:y|ies)|packages?|librar(?:y|ies)|modules?)$/i

function bansNew(rule: string): boolean {
    if (!/^\W*(?:please\s+)?(?:never|do not|don['’]t|no)\b/i.test(rule))
        return false
    const words = wordsOf(rule).filter((word) => !ASIDE.test(word))
    return (
        words.some((word) => NEW.test(word))
        && words.some((word) => PACKAGE.test(word))
        && words.every((word) => NEW.test(word) || PACKAGE.test(word))
    )
}

export async function movedPackages(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<PackageChange[]> {
    return (await versionsOf(env, dir, base, diff)).flatMap(([before, after]) =>
        diffVersions(before, after, false),
    )
}

export async function movedByFile(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<MovedPackage[]> {
    return (await versionsOf(env, dir, base, diff)).flatMap(
        ([before, after, path]) =>
            diffVersions(before, after, false).map(({ name, from, to }) => ({
                path,
                name,
                from,
                to,
                came: (after.get(name) ?? []).filter(
                    (version) => !before.get(name)?.includes(version),
                ),
                went: (before.get(name) ?? []).filter(
                    (version) => !after.get(name)?.includes(version),
                ),
                stays: after.has(name),
            })),
    )
}

// An update never takes a building block back: only an undo may.
export async function gateOlder(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<Proof> {
    const back = (await versionsOf(env, dir, base, diff)).flatMap(
        ([before, after]) => wentBack(before, after),
    )
    return {
        name: 'gate:older',
        ok: back.length === 0,
        detail:
            back.length === 0 ?
                'no package goes back to an older version'
            :   back
                    .map(
                        ({ name, from, to }) => `${name} from ${from} to ${to}`,
                    )
                    .join(', '),
        durationMs: 0,
    }
}

async function versionsOf(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<[before: Versions, after: Versions, path: string][]> {
    const found: [Versions, Versions, string][] = []
    for (const { path } of diff.changes) {
        if (!isDependencyFile(path)) continue
        const at = async (ref: string) => {
            const shown = await git(env, dir, ['show', `${ref}:${path}`])
            return shown.code === 0 ? readVersions(path, shown.stdout) : null
        }
        const [before, after] = [await at(base), await at(diff.tree)]
        if (before && after) found.push([before, after, path])
    }
    return found
}

export const RULE_GATE = 'gate:rules'

// A rule a change breaks, what breaks it in words the page can show, and the building blocks that do.
export type Broken = { rule: string; how: string; parts: string[] }

// The first rule the change breaks in so many words. Finding none says nothing: only a reading can tell a rule is kept.
export async function gateRules(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
    rules: readonly string[],
): Promise<Broken | null> {
    if (rules.length === 0) return null
    const moved = (await movedPackages(env, dir, base, diff)).map(
        ({ name }) => name,
    )
    for (const said of rules) {
        const parts = namedBy(said, moved)
        if (parts.length > 0) return movedBy(said, parts)
        const ban = fileBan(said)
        const hit =
            ban
            && diff.changes.find(
                ({ path, status }) =>
                    (ban.edits || status === 'D') && covers(ban.path, path),
            )
        if (hit)
            return {
                rule: said,
                how: `It changes ${hit.path.split('/').pop()}.`,
                parts: [],
            }
        if (!bansNew(said)) continue
        const added = await newPackages(env, dir, base, diff)
        if (added.length > 0)
            return {
                rule: said,
                how: `It adds ${added.join(', ')}.`,
                parts: [],
            }
    }
    return null
}

export const movedBy = (rule: string, parts: string[]): Broken => ({
    rule,
    how: `It moves ${parts.join(', ')} to another version.`,
    parts,
})

export const ruleProof = (broken: Broken): Proof => ({
    name: RULE_GATE,
    ok: false,
    detail: `the owner's rule "${broken.rule}" is broken: ${broken.how}`,
    durationMs: 0,
})
