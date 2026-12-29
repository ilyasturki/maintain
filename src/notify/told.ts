import { changeOf } from '../api/change.ts'
import { needsOf } from '../api/home.ts'
import type { NeedsYou } from '../api/product.ts'
import type { QueryEnv } from '../api/queries.ts'
import { whenOf } from '../api/when.ts'
import { BRAND } from '../core/brand.ts'
import { getFinding } from '../core/finding.ts'
import { type App, findApp } from '../core/registry.ts'
import { readPerson } from './person.ts'
import type { Message, Told } from './types.ts'

const LISTED = 5

const bare = (text: string): string => text.replace(/\.$/, '')
const ended = (text: string): string =>
    /[.!?]$/.test(text) ? text : `${text}.`

const named = (app: App | null, id: string): string => app?.name ?? id

function asked(need: NeedsYou, repair: boolean): string {
    if (need.question) return ended(need.question.text)
    if (need.type !== 'ready') return 'It needs your decision.'
    return repair ?
            'The repair is ready for your yes.'
        :   'A change is ready for your yes.'
}

const block = (lines: string[]): Told['blocks'] => [{ title: null, lines }]

export async function toldAtOnce(
    env: QueryEnv,
    message: Message,
    findingId: string,
    reason: string,
): Promise<Told | null> {
    const finding = getFinding(env.db, findingId)
    if (!finding) return null
    const app = findApp(env.db, finding.appId)
    const name = named(app, finding.appId)
    const picture = app?.picture ?? null
    const onApp = `#/apps/${encodeURIComponent(finding.appId)}`
    const onChange = `#/changes/${encodeURIComponent(finding.id)}`
    const titled = message.title.replace(finding.appId, () => name)
    if (reason.startsWith('down:'))
        return {
            subject: `${name} is down since ${whenOf(readPerson(env.db).clock).hour(reason.slice(5))}`,
            heading: 'Your customers cannot open it.',
            blocks: block(['Nothing answers at its address.']),
            button: 'Open',
            path: onApp,
            picture,
        }
    if (reason.startsWith('up:'))
        return {
            subject: titled,
            heading: 'It answers again.',
            blocks: [],
            button: 'Open',
            path: onApp,
            picture,
        }
    if ((message.members ?? 1) > 1)
        return {
            subject: titled,
            heading: 'Open it to see them.',
            blocks: [],
            button: 'Open',
            path: onApp,
            picture,
        }
    const change = await changeOf(env, finding.id)
    const { says } = change
    const need = (await needsOf(env)).find((n) => n.changeId === finding.id)
    const head = bare(says.title)
    const advice =
        says.advice === 'yes' ? 'Our advice: say yes.'
        : says.advice === 'no' ? 'Our advice: leave it as it is.'
        : null
    const heading =
        need ? asked(need, change.kind === 'repair') : ended(says.what)
    return {
        subject: head.includes(name) ? head : `${name}: ${head}`,
        heading,
        blocks: block(
            [says.body, advice].filter(
                (line): line is string => Boolean(line) && line !== heading,
            ),
        ),
        button: need ? 'Open and answer' : 'Open',
        path: onChange,
        picture,
    }
}

const DONE = new Set(['merged'])
const FAILED = new Set(['gave_up', 'failed_gate', 'agent_failed', 'reverted'])
const ASKED = new Set(['proposed', 'needs_you'])

export function lastEvent(env: Pick<QueryEnv, 'db'>): number {
    return (
        env.db
            .query<{ id: number | null }, []>(
                'SELECT MAX(id) AS id FROM events',
            )
            .get()?.id ?? 0
    )
}

// Null when nothing happened since `cursor`.
export async function toldThisMorning(
    env: QueryEnv,
    cursor: number,
    until: number,
): Promise<Told | null> {
    const events = env.db
        .query<
            { findingId: string; actor: string; action: string },
            [number, number]
        >(
            `SELECT finding_id AS findingId, actor, action FROM events
             WHERE id > ? AND id <= ? AND finding_id IS NOT NULL ORDER BY id`,
        )
        .all(cursor, until)
    const done = new Set<string>()
    const failed = new Set<string>()
    let fresh = false
    for (const { findingId, actor, action } of events) {
        if (ASKED.has(action)) fresh = true
        if (actor === 'user') continue
        if (DONE.has(action)) {
            done.add(findingId)
            failed.delete(findingId)
        } else if (FAILED.has(action)) {
            failed.add(findingId)
            done.delete(findingId)
        }
    }
    const needs = await needsOf(env)
    for (const { changeId } of needs) {
        done.delete(changeId)
        failed.delete(changeId)
    }
    fresh &&= needs.length > 0
    if (!fresh && done.size === 0 && failed.size === 0) return null

    const lineOf = async (id: string): Promise<string | null> => {
        const finding = getFinding(env.db, id)
        if (!finding) return null
        const name = named(findApp(env.db, finding.appId), finding.appId)
        const { says } = await changeOf(env, id)
        return `${name}: ${ended(says.what)}`
    }
    const blocks: Told['blocks'] = []
    const counted: string[] = []
    const add = async (
        title: string,
        ids: string[],
        said: (n: number) => string,
    ): Promise<void> => {
        const found = ids.filter((id) => getFinding(env.db, id))
        if (found.length === 0) return
        const lines = await Promise.all(found.slice(0, LISTED).map(lineOf))
        if (found.length > LISTED)
            lines.push(`And ${found.length - LISTED} more.`)
        blocks.push({
            title,
            lines: lines.filter((line): line is string => line !== null),
        })
        counted.push(said(found.length))
    }
    await add(
        'Needs you',
        needs.map((need) => need.changeId),
        (n) => (n === 1 ? '1 thing needs you' : `${n} things need you`),
    )
    await add('Done', [...done], (n) => `${n} done`)
    await add('Did not work', [...failed], (n) => `${n} did not work`)
    if (blocks.length === 0) return null
    return {
        subject: `${BRAND} this morning: ${counted.join(', ')}`,
        heading: `${counted.join(', ')}.`,
        blocks,
        button: 'Open',
        path: '#/?open=away',
        picture: null,
        push: `${counted.join(', ')}. ${blocks[0]!.lines[0]}`,
    }
}
