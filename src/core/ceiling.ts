import { ANY_OWN_CHANGE } from './policy-defaults.ts'
import type { DepsConfig, FixLimits } from './policy.ts'
import type { Sections } from './settings.ts'
import {
    BOT_PRS,
    type BotPrs,
    type Mode,
    type Policy,
    WATCHERS,
} from './types.ts'

export type Clamped<T> = { value: T; overreach: string[] }

const MODE_RANK: Record<Mode, number> = { report: 0, propose: 1, auto: 2 }
const BOT_RANK: Record<BotPrs, number> = { report: 0, propose: 1, merge: 2 }

export function botCeiling(mode: Mode): BotPrs {
    return (
        BOT_PRS.find((entry) => BOT_RANK[entry] === MODE_RANK[mode]) ?? 'report'
    )
}

const LOWER_POLICY = [
    'maxFixesPerDay',
    'maxAttempts',
    'budgetUsdPerFix',
] as const satisfies readonly (keyof Policy)[]

const LOWER_FIX = [
    'maxChangedLines',
    'maxFiles',
    'dailyBudgetUsd',
    'dailyAttempts',
    'proofTimeoutMinutes',
] as const satisfies readonly (keyof FixLimits)[]

const RAISE_FIX = [
    'backoffMinutes',
] as const satisfies readonly (keyof FixLimits)[]

function coveredBy(entry: string, allowed: readonly string[]): boolean {
    if (allowed.includes(entry)) return true
    if (allowed.includes(ANY_OWN_CHANGE) && !entry.startsWith('ci/bot-pr'))
        return true
    const colon = entry.indexOf(':')
    return colon > 0 && allowed.includes(entry.slice(0, colon))
}

export function clampPolicy(
    owner: Policy,
    ownerMode: Mode | undefined,
    repo: Partial<Policy>,
): Clamped<Partial<Policy>> {
    const value: Partial<Policy> = {}
    const overreach: string[] = []
    const ceiling: Mode = ownerMode ?? 'report'
    if (repo.mode !== undefined) {
        if (MODE_RANK[repo.mode] > MODE_RANK[ceiling]) overreach.push('mode')
        else if (ownerMode !== undefined) value.mode = repo.mode
    }
    if (repo.autoMerge !== undefined) {
        const kept = repo.autoMerge.filter((entry) =>
            coveredBy(entry, owner.autoMerge),
        )
        if (kept.length < repo.autoMerge.length) overreach.push('autoMerge')
        value.autoMerge = kept
    }
    for (const key of LOWER_POLICY) {
        const entry = repo[key]
        if (entry === undefined) continue
        if (entry > owner[key]) overreach.push(key)
        else value[key] = entry
    }
    if (repo.botPrMinAgeHours !== undefined) {
        if (repo.botPrMinAgeHours < owner.botPrMinAgeHours)
            overreach.push('botPrMinAgeHours')
        else value.botPrMinAgeHours = repo.botPrMinAgeHours
    }
    if (repo.agentAutoMerge !== undefined) {
        if (repo.agentAutoMerge && !owner.agentAutoMerge)
            overreach.push('agentAutoMerge')
        else value.agentAutoMerge = repo.agentAutoMerge
    }
    if (repo.botAuthors !== undefined) {
        const kept = repo.botAuthors.filter((name) =>
            owner.botAuthors.includes(name),
        )
        if (kept.length < repo.botAuthors.length) overreach.push('botAuthors')
        value.botAuthors = kept
    }
    if (repo.botPrs !== undefined) {
        const own = owner.botPrs ?? botCeiling(ceiling)
        const limit =
            BOT_RANK[own] < BOT_RANK[botCeiling(ceiling)] ?
                own
            :   botCeiling(ceiling)
        if (BOT_RANK[repo.botPrs] > BOT_RANK[limit]) overreach.push('botPrs')
        else value.botPrs = repo.botPrs
    }
    return { value, overreach }
}

export function clampFix(
    owner: FixLimits,
    repo: Partial<FixLimits>,
): Clamped<Partial<FixLimits>> {
    const value: Partial<FixLimits> = {}
    const overreach: string[] = []
    for (const key of LOWER_FIX) {
        const entry = repo[key]
        if (entry === undefined) continue
        if (entry > owner[key]) overreach.push(key)
        else value[key] = entry
    }
    for (const key of RAISE_FIX) {
        const entry = repo[key]
        if (entry === undefined) continue
        if (entry < owner[key]) overreach.push(key)
        else value[key] = entry
    }
    return { value, overreach }
}

export function clampDeps(
    owner: DepsConfig,
    repo: Partial<DepsConfig>,
): Clamped<Partial<DepsConfig>> {
    const value: Partial<DepsConfig> = {}
    const overreach: string[] = []
    if (repo.flakeMaxAgeDays !== undefined)
        value.flakeMaxAgeDays = repo.flakeMaxAgeDays
    if (repo.minReleaseAgeDays !== undefined) {
        if (repo.minReleaseAgeDays < owner.minReleaseAgeDays)
            overreach.push('minReleaseAgeDays')
        else value.minReleaseAgeDays = repo.minReleaseAgeDays
    }
    return { value, overreach }
}

export function clampSections(
    owner: Sections,
    intervalOwner: Record<string, number>,
    repo: Sections,
): Clamped<Sections> {
    const value: Sections = { schedule: {}, watchers: {}, detectors: {} }
    const overreach: string[] = []
    for (const watcher of WATCHERS) {
        const every = repo.schedule[watcher]
        if (every !== undefined) {
            if (every < (intervalOwner[watcher] ?? 0))
                overreach.push(`schedule.${watcher}`)
            else value.schedule[watcher] = every
        }
        const on = repo.watchers[watcher]
        if (on !== undefined) {
            if (on && owner.watchers[watcher] === false)
                overreach.push(`watchers.${watcher}`)
            else value.watchers[watcher] = on
        }
    }
    for (const [id, on] of Object.entries(repo.detectors)) {
        if (on && owner.detectors[id] === false)
            overreach.push(`detectors.${id}`)
        else value.detectors[id] = on
    }
    return { value, overreach }
}
