import type { Proof } from '../core/attempts.ts'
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

const FORBIDS = /\b(?:never|do not|don['’]t|must not|mustn['’]t|no|without)\b/i
const TOUCH = 'touch|change|edit|modify|alter|update|rewrite|rename|move'
const REMOVE = 'remove|delete|drop'
const VERB = `(?:${TOUCH}|${REMOVE})\\b`
// The verb must be the forbidden one: "do not add comments when you edit src/" protects nothing.
const FORBIDDEN = new RegExp(
    `\\b(?:never|do not|don['’]t|must not|mustn['’]t|no(?:\\s?(?:one|body)\\s+\\w+)?)[\\s,]+(?:(?:ever|\\w+ly)[\\s,]+)*(${VERB}(?:(?:\\s*,\\s*|\\s+(?:or|and|nor)\\s+(?:ever\\s+)?)${VERB})*)`,
    'gi',
)
const NEW_PACKAGE =
    /\b(?:new|add(?:ing)?|install(?:ing)?|more|extra)\b[^.]*\b(?:dependenc(?:y|ies)|packages?|librar(?:y|ies)|modules?)\b/i
const PATH =
    /[\w@.*-]*(?:\/[\w@.*[\]-]+)+\/?|\b[\w-]+\/|(?<![\w.])\.?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,6}\b/gi
const FOLDER =
    /\b(?:the\s+)?["'`]?([\w.-]+)["'`]?\s+(?:folder|directory|file)\b/gi

type Rule = { said: string; paths: string[]; removes: boolean }

function pathsIn(rule: string): string[] {
    return [
        ...(rule.match(PATH) ?? []),
        ...[...rule.matchAll(FOLDER)].map((found) => found[1] as string),
    ].filter((path) => !/^(?:the|this|that|any|a|e\.g|i\.e)$/i.test(path))
}

function readRule(said: string): Rule | null {
    const verbs = [...said.matchAll(FORBIDDEN)].map((found) => found[1]).join()
    if (!verbs) return null
    const touch = new RegExp(`\\b(?:${TOUCH})\\b`, 'i').test(verbs)
    const paths = pathsIn(said)
    return paths.length > 0 ? { said, paths, removes: !touch } : null
}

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
    /^(?:never|ever|do|not|don['’]t|must|mustn['’]t|no|one|body|nobody|please|the|a|an|any|anything|all|of|in|inside|under|to|or|and|nor|is|are|be|my|our|your|app|files?|folders?|director(?:y|ies)|touch(?:ed)?|changed?|edit|modify|alter|updated?|rewrite|rename|moved?|removed?|deleted?|drop)$/i
const sentencesOf = (rule: string): string[] =>
    rule.split(/(?<=[.;!?])\s+|\n+/).filter((part) => /\w/.test(part))

const wordsOf = (sentence: string): string[] =>
    sentence
        .split(/[\s,;:]+/)
        .map((word) => word.replace(/^["'`(]+|["'`).!?]+$/g, ''))
        .filter(Boolean)

const TOUCHES = new RegExp(`\\b(?:${TOUCH})\\b`, 'i')

const forbidsTouching = (sentence: string): boolean =>
    [...sentence.matchAll(FORBIDDEN)].some((found) =>
        TOUCHES.test(found[1] as string),
    )

// The building blocks a rule forbids to move in so many words.
export function namedBy(rule: string, names: readonly string[]): string[] {
    return sentencesOf(rule).flatMap((sentence) => {
        if (!forbidsTouching(sentence)) return []
        const words = wordsOf(sentence).filter((word) => !ASIDE.test(word))
        const named = names.filter((name) =>
            words.some((word) => word.toLowerCase() === name.toLowerCase()),
        )
        const others = words.filter(
            (word) =>
                !/^(?:packages?|librar(?:y|ies)|versions?)$/i.test(word)
                && !names.some(
                    (name) => name.toLowerCase() === word.toLowerCase(),
                ),
        )
        return others.length === 0 ? named : []
    })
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
): Promise<[before: Versions, after: Versions][]> {
    const found: [Versions, Versions][] = []
    for (const { path } of diff.changes) {
        if (!isDependencyFile(path)) continue
        const at = async (ref: string) => {
            const shown = await git(env, dir, ['show', `${ref}:${path}`])
            return shown.code === 0 ? readVersions(path, shown.stdout) : null
        }
        const [before, after] = [await at(base), await at(diff.tree)]
        if (before && after) found.push([before, after])
    }
    return found
}

export const RULE_GATE = 'gate:rules'

// A rule a change breaks, what breaks it in words the page can show, and the building blocks that do.
export type Broken = { rule: string; how: string; parts: string[] }

// Said otherwise than in so many words, only a reading can tell.
const EXCEPT = /\b(?:unless|except)\b/i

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
        if (EXCEPT.test(said)) continue
        const rule = readRule(said)
        const hit =
            rule
            && diff.changes.find(
                (change) =>
                    (!rule.removes || change.status === 'D')
                    && rule.paths.some((path) => covers(path, change.path)),
            )
        if (hit)
            return {
                rule: said,
                how: `It changes ${hit.path.split('/').pop()}.`,
                parts: [],
            }
        if (!FORBIDS.test(said) || !NEW_PACKAGE.test(said)) continue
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
