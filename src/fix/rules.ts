import type { Proof } from '../core/attempts.ts'
import {
    type PackageChange,
    diffVersions,
    isDependencyFile,
    readVersions,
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
const NEW_ASIDE =
    /^(?:new|add(?:ing)?|install(?:ing)?|more|extra|packages?|dependenc(?:y|ies)|librar(?:y|ies)|modules?|without|asking|me|first)$/i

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

// The building blocks a rule forbids to move in so many words, so that no AI has to read it.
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

// Whether the code alone can hold a move of these building blocks to this rule, every word of it read.
export function isPlainRule(
    rule: string,
    names: readonly string[] = [],
): boolean {
    return sentencesOf(rule).every((sentence) => {
        if (namedBy(sentence, names).length > 0) return true
        const paths = pathsIn(sentence)
        const left = wordsOf(sentence).filter(
            (word) => !ASIDE.test(word) && !paths.includes(word),
        )
        if (readRule(sentence)) return left.length === 0
        return (
            FORBIDS.test(sentence)
            && NEW_PACKAGE.test(sentence)
            && !new RegExp(`\\b(?:${TOUCH}|${REMOVE})\\b`, 'i').test(sentence)
            && left.every((word) => NEW_ASIDE.test(word))
        )
    })
}

export async function movedPackages(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
): Promise<PackageChange[]> {
    const moved: PackageChange[] = []
    for (const { path } of diff.changes) {
        if (!isDependencyFile(path)) continue
        const at = async (ref: string) => {
            const shown = await git(env, dir, ['show', `${ref}:${path}`])
            return shown.code === 0 ? readVersions(path, shown.stdout) : null
        }
        const [before, after] = [await at(base), await at(diff.tree)]
        if (before && after) moved.push(...diffVersions(before, after, false))
    }
    return moved
}

export const RULE_GATE = 'gate:rules'

export async function gateRules(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Pick<Diff, 'changes' | 'tree'>,
    rules: readonly string[],
): Promise<Proof | null> {
    let checked = 0
    const broken = (said: string, how: string): Proof => ({
        name: RULE_GATE,
        ok: false,
        detail: brokenBy(said, how),
        durationMs: 0,
    })
    const moved =
        rules.length === 0 ?
            []
        :   (await movedPackages(env, dir, base, diff)).map(({ name }) => name)
    for (const said of rules) {
        const [named] = namedBy(said, moved)
        if (named) return broken(said, `${named} was moved`)
        const rule = readRule(said)
        if (rule) {
            checked++
            const hit = diff.changes.find(
                (change) =>
                    (!rule.removes || change.status === 'D')
                    && rule.paths.some((path) => covers(path, change.path)),
            )
            if (hit) return broken(said, `${hit.path} was changed`)
        }
        if (FORBIDS.test(said) && NEW_PACKAGE.test(said)) {
            checked++
            const added = await newPackages(env, dir, base, diff)
            if (added.length > 0)
                return broken(said, `${added.join(', ')} was added`)
        }
    }
    return checked === 0 ? null : (
            {
                name: RULE_GATE,
                ok: true,
                detail: `${checked} of the owner's rules checked in the diff`,
                durationMs: 0,
            }
        )
}

export const brokenBy = (rule: string, how: string): string =>
    `the owner's rule "${rule}" is broken: ${how}`

export const brokenRule = (proof: Pick<Proof, 'detail'>): string | null =>
    /^the owner's rule "([\s\S]*)" is broken: /.exec(proof.detail)?.[1] ?? null
