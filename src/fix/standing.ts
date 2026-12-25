import type { Attempt, Proof } from '../core/attempts.ts'
import { listAttempts } from '../core/attempts.ts'
import type { Db } from '../core/db.ts'
import type { Finding, Plan } from '../core/finding.ts'
import type { Json } from '../core/types.ts'
import {
    type MovedPackage,
    type Shown,
    keepShown,
    shownOf,
} from '../core/yes.ts'
import {
    baseName,
    compare,
    isDependencyFile,
    readVersions,
} from '../detectors/ci/bot-pr-versions.ts'
import { movedWords } from '../detectors/deps/outdated.ts'
import { titles } from '../detectors/titles.ts'
import type { FixEnv } from './env.ts'
import type { Diff } from './gates.ts'
import { git } from './git.ts'
import { isUpdate, itemsOf, namesOut } from './judge.ts'
import { without } from './narrow.ts'
import { movedByFile } from './rules.ts'
import { newDoubt } from './sight.ts'

// A Python package is written foo_bar in one file and foo-bar in the next.
const plain = (name: string): string =>
    name.toLowerCase().replace(/[-_.]+/g, '-')

export async function rememberShown(
    env: FixEnv,
    finding: Finding,
    dir: string,
    base: string,
    diff: Diff,
    made: { attempt: number; headSha: string; strength: string },
): Promise<void> {
    const { title, detail, evidence, recipe } = finding
    keepShown(env.db, finding.id, {
        ...made,
        files: diff.changes.map(({ path }) => path),
        moved: await movedByFile(env, dir, base, diff),
        plan: { title, detail, evidence, recipe },
    })
}

// What the owner's yes to this very change holds, null for one it does not outlive.
export function agreedTo(
    db: Db,
    finding: Finding,
    proven: Pick<Attempt, 'headSha' | 'how'>,
): Shown | null {
    const shown = shownOf(db, finding.id)
    return (
            finding.fix === 'deterministic'
                && isUpdate(finding)
                && proven.how === 'recipe'
                && shown?.headSha === proven.headSha
                && partsOf(shown, finding.kind).length > 0
        ) ?
            shown
        :   null
}

type Agreed = { name: string; to?: string; moved: MovedPackage[] }

const asUpdate = (kind: string, raw: Pick<Plan, 'title' | 'evidence'>) => ({
    kind,
    fix: 'deterministic' as const,
    title: raw.title,
    evidence: raw.evidence,
})

function partsOf(shown: Shown, kind: string): Agreed[] {
    return itemsOf(asUpdate(kind, shown.plan)).flatMap(({ name, to }) => {
        const moved = shown.moved.filter(
            (one) => one.to !== null && plain(one.name) === plain(name),
        )
        return moved.length > 0 ? [{ name, moved, ...(to ? { to } : {}) }] : []
    })
}

export const unshown = (yes: Shown, names: readonly string[]): string[] => {
    const shown = new Set(yes.moved.map(({ name }) => plain(name)))
    return names.filter((name) => !shown.has(plain(name)))
}

type Place = 'behind' | 'online' | 'gone'

async function placeOf(
    env: FixEnv,
    dir: string,
    base: string,
    { moved }: Agreed,
): Promise<Place> {
    let found: Place = 'gone'
    for (const one of moved) {
        const { path, name, to } = one
        const file = await git(env, dir, ['show', `${base}:${path}`])
        const now =
            (file.code === 0 && readVersions(path, file.stdout)?.get(name))
            || []
        if (now.length === 0) continue
        const reached =
            !wentFrom(one).some((version) => now.includes(version))
            && now.some((version) => compare(version, to as string) >= 0)
        if (!reached) return 'behind'
        found = 'online'
    }
    return found
}

function only(
    kind: string,
    raw: Plan,
    wanted: ReadonlySet<string>,
): Plan | null {
    const all = itemsOf(asUpdate(kind, raw)).map(({ name }) => name)
    const left = all.filter((name) => !wanted.has(name))
    if (left.length === 0) return raw
    const recipe = raw.recipe && without(raw.recipe, all, left)
    if (!recipe) return null
    const evidence = raw.evidence as { packages: { name: string }[] }
    const words = kind === 'outdated' ? movedWords(raw.evidence, wanted) : null
    return {
        title: words?.what ?? titles.vulnerable([...wanted]),
        detail: words?.why ?? raw.detail,
        recipe,
        evidence: {
            ...evidence,
            packages: evidence.packages.filter(({ name }) => wanted.has(name)),
        } as unknown as Json,
    }
}

// What is left to do of what the owner agreed to, never past the versions they were shown.
export async function planWithin(
    env: FixEnv,
    dir: string,
    base: string,
    finding: Finding,
    yes: Shown,
    now: Plan | undefined,
): Promise<Plan | 'online' | 'partly' | 'gone'> {
    const { kind } = finding
    const listed = new Map(
        now ? itemsOf(asUpdate(kind, now)).map((i) => [i.name, i.to]) : [],
    )
    const parts = partsOf(yes, kind)
    const places = await Promise.all(
        parts.map((part) => placeOf(env, dir, base, part)),
    )
    // An old copy that was never shown can stay online beside the new version.
    const isBehind = ({ name, to }: Agreed, i: number): boolean =>
        listed.has(name)
        && (places[i] === 'behind'
            || (to !== undefined && listed.get(name) === to))
    const behind = parts.filter(isBehind)
    const wanted = new Set(behind.map(({ name }) => name))
    const same = behind.every(({ name, to }) => listed.get(name) === to)
    const plan =
        wanted.size > 0
        && only(kind, same && now?.recipe ? now : yes.plan, wanted)
    if (plan) return plan
    if (!places.includes('online')) return 'gone'
    return places.includes('behind') ? 'partly' : 'online'
}

const isAmber = ({ level }: Proof): boolean => level === 'amber'

// What moved in them is read from the lock file beside them.
const NO_VERSIONS = new Set(['go.sum', 'pyproject.toml'])

export type Beyond = 'other' | 'doubt' | 'rule' | 'checks'

const NAMED = 3

const listed = (items: string[]): string => {
    const rest = items.length - NAMED
    const all =
        rest > 0 ? [...items.slice(0, NAMED), `${rest} more`] : [...items]
    const last = all.pop() as string
    return all.length > 0 ? `${all.join(', ')} and ${last}` : last
}

// package.json writes a range where the lock file writes the version.
const bare = (version: string | null | undefined): string | null =>
    version?.replace(/^[\^~=>v]+/, '') ?? null

const cameIn = ({ to, came }: MovedPackage): string[] =>
    came ?? (to === null ? [] : [to])

const wentFrom = ({ from, went }: MovedPackage): string[] =>
    went ?? (from === null ? [] : [from])

// Old copies the owner saw leave, beside a version that is there already.
const leavesAsShown = (one: MovedPackage, shown: MovedPackage): boolean =>
    one.to === null
    && one.stays === true
    && wentFrom(one).every((version) => wentFrom(shown).includes(version))

// The packages and versions that were not on the page the owner said yes to.
function unseenWords(
    shown: readonly MovedPackage[],
    moved: readonly MovedPackage[],
): string | null {
    const changed = new Set<string>()
    const added = new Set<string>()
    const removed = new Set<string>()
    for (const one of moved) {
        const { name, to } = one
        const before = shown.filter((each) => plain(each.name) === plain(name))
        if (to === null) {
            if (!one.stays && !before.some((each) => each.to === null))
                removed.add(name)
            continue
        }
        const seen = new Set(before.flatMap(cameIn).map(bare))
        const was = bare(before.find((each) => each.to !== null)?.to)
        for (const version of cameIn(one)) {
            const now = bare(version)
            if (seen.has(now)) continue
            if (was && version === to)
                changed.add(`${name} ${now} instead of ${was}`)
            else added.add(`${name} ${now}`)
        }
    }
    const brought = [...changed, ...added]
    const words = [
        brought.length > 0
            && `It now ${changed.size > 0 ? '' : 'also '}brings ${listed(brought)}.`,
        removed.size > 0 && `It now takes out ${listed([...removed])}.`,
    ].filter(Boolean)
    return words.join(' ') || null
}

// What the change made again holds that the yes did not cover, null when it covers it all.
export async function beyondYes(
    env: FixEnv,
    dir: string,
    base: string,
    diff: Diff,
    finding: Finding,
    yes: Shown,
    made: { proofs: readonly Proof[]; strength: string; blocked: boolean },
): Promise<{ cause: Beyond; news: string | null } | null> {
    const agreed =
        listAttempts(env.db, finding.id).find(({ n }) => n === yes.attempt)
            ?.proofs ?? []
    const before = namesOut(agreed)
    if ([...namesOut(made.proofs)].some((name) => !before.has(name)))
        return { cause: 'rule', news: null }
    const moved = await movedByFile(env, dir, base, diff)
    const isShown = (one: MovedPackage): boolean =>
        yes.moved.some(
            (each) =>
                each.path === one.path
                && each.name === one.name
                && (each.to === one.to || leavesAsShown(one, each))
                && cameIn(one).every((version) =>
                    cameIn(each).includes(version),
                ),
        )
    const readable = await Promise.all(
        diff.changes
            .filter(
                ({ path }) =>
                    isDependencyFile(path) && !NO_VERSIONS.has(baseName(path)),
            )
            .map(async ({ path }) => {
                const file = await git(env, dir, [
                    'show',
                    `${diff.tree}:${path}`,
                ])
                return file.code === 0 && readVersions(path, file.stdout)
            }),
    )
    const came = new Set(moved.map(({ name }) => plain(name)))
    if (
        diff.changes.some(({ path }) => !yes.files.includes(path))
        || readable.some((file) => !file)
        || !moved.every(isShown)
        || itemsOf(finding).some(
            ({ name }) => !before.has(name) && !came.has(plain(name)),
        )
    )
        return { cause: 'other', news: unseenWords(yes.moved, moved) }
    if (newDoubt(agreed, made.proofs) !== null)
        return { cause: 'doubt', news: null }
    return (
            made.blocked
                || (made.proofs.some(isAmber) && !agreed.some(isAmber))
                || (made.strength !== yes.strength
                    && made.strength !== 'strong')
        ) ?
            { cause: 'checks', news: null }
        :   null
}
