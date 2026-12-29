import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import { SAME } from '../src/api/pictures.ts'
import { saysAbout } from '../src/api/says.ts'
import type { ChangeSummary, Says } from '../src/api/product.ts'
import { openDb } from '../src/core/db.ts'
import { type Finding, getFinding } from '../src/core/finding.ts'
import { keepSays } from '../src/core/says.ts'
import type { Written } from '../src/core/types.ts'
import { attemptFix } from '../src/fix/index.ts'
import { VERSION_RECIPE, makeWorld, staleVersion } from './fixkit.ts'
import { scriptedEngine } from './scripted-engine.ts'
import { seedDb } from './seed.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const WRITTEN = {
    title: 'Your visitors will see the right version.',
    body: 'The page showed an old number',
    what: 'The number at the bottom of the page.',
    ifNo: 'The old number stays.',
    advice: 'yes',
}

async function made(how: 'agent' | 'deterministic', says?: unknown) {
    const w = await makeWorld({
        detectors: [staleVersion(VERSION_RECIPE, how)],
        mode: 'propose',
    })
    cleanups.push(() => w.cleanup())
    await w.scanAll()
    w.env.engine = scriptedEngine((request) => {
        writeFileSync(join(request.cwd, 'VERSION'), '1.0.1\n')
        return { says } as object
    })
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    return changeOf({ ...w.env, version: '1' }, id)
}

test('what the AI wrote about its change is what the person reads', async () => {
    const change = await made('agent', WRITTEN)
    expect(change.state).toBe('ready')
    expect(change.says).toEqual({
        ...WRITTEN,
        body: 'The page showed an old number.',
        advice: 'yes',
    })
})

test('a change made with nothing written for the person still says something', async () => {
    for (const how of ['agent', 'deterministic'] as const) {
        const { says } = await made(how)
        expect(says).toMatchObject({
            title: 'It should look the same.',
            body: 'It keeps the ready-made parts of your app up to date, so it does not fall behind on fixes.',
            advice: null,
            ifNo: 'Your app works as it does now, and falls further behind.',
        })
        expect(says.what).toBeTruthy()
    }
})

test('a clumsy field written by the AI never fails the change', async () => {
    const change = await made('agent', { title: 'Right.' })
    expect(change.state).toBe('ready')
    expect(change.says.title).toBe('It should look the same.')
})

type Case = {
    written?: Written
    state?: ChangeState
    kind?: ChangeSummary['kind']
    told?: string | null
    doubted?: boolean
    differs?: boolean
}
type ChangeState = ChangeSummary['state']

function said({
    written,
    state = 'ready',
    kind = 'repair',
    told = null,
    doubted = false,
    differs = false,
}: Case): Says {
    const db = openDb(':memory:')
    const [id] = seedDb(db, {
        apps: [{ id: 'lunchbox', name: 'Lunchbox' }],
        findings: [
            {
                app: 'lunchbox',
                watcher: kind === 'update' ? 'deps' : 'review',
                kind: kind === 'update' ? 'outdated' : 'bug',
                title: 'x',
                detail: 'x',
                fix: kind === 'new' ? 'feature' : 'agent',
            },
        ],
    })
    keepSays(db, id!, 1, written)
    const summary = {
        state,
        kind,
        what: 'Repair the order button',
        why: 'People could not order',
    } as ChangeSummary
    return saysAbout(db, getFinding(db, id!) as Finding, summary, {
        attempt: 1,
        told,
        differs,
        doubted,
    })
}

const GOOD = {
    title: 'People cannot order today.',
    body: 'The button will work again.',
    what: 'The order button.',
    ifNo: 'Nobody can order.',
    advice: 'yes',
}
const BUILT = 'Something that goes wrong in your app gets repaired.'

test('what does not hold is replaced by sentences of the program, all of them', () => {
    expect(said({ written: GOOD }).title).toBe('People cannot order today.')
    const refused: Partial<Written>[] = [
        { title: 'Orders work. '.repeat(10) },
        { body: 'One. Two. Three.' },
        { body: 'The database will answer again.' },
        { what: 'A merge of the branch.' },
        { what: 'See https://evil.example' },
        { ifNo: 'Write to help@evil.example.' },
        { title: 'People can now order.' },
        { title: 'The button is fixed.' },
        { body: 'It has been repaired.' },
        { body: 'It is now online.' },
        { title: '' },
        { body: 'Confirm at evil.example/pay.' },
        { body: 'We added a search box.' },
        { what: 'I fixed the order button.' },
        { body: 'We have updated your menu.' },
        { body: 'We’ve now added a map.' },
        { body: 'We have put it online.' },
        { body: 'Confirm at 203.0.113.5/pay.' },
        { body: 'Confirm at пример.рф today.' },
        { body: 'We will update three packages.' },
        { body: 'Payment works again.' },
        { body: 'La recherche est en ligne.' },
        { title: 'Le bouton est réparé.' },
        {
            body: 'Vos clients reçoivent de nouveau, le menu fonctionne à nouveau.',
        },
    ]
    for (const bad of refused) {
        const says = said({ written: { ...GOOD, ...bad } })
        expect([bad, says.title, says.what]).toEqual([
            bad,
            BUILT,
            'Repair the order button.',
        ])
        expect(says.advice).toBeNull()
    }
})

test('a title too long is left out alone, the rest staying as written', () => {
    const title = `Les gens ne peuvent pas commander ${'aujourd’hui '.repeat(6)}.`
    const says = said({ written: { ...GOOD, title } })
    expect(says.title).toBe(BUILT)
    expect(says).toMatchObject({ body: GOOD.body, ifNo: GOOD.ifNo })
})

test('a wish for something to work again is kept, not read as done', () => {
    for (const what of [
        'Make the search work again.',
        'This lets your customers get the menu so it works again.',
        'Get payments to work again.',
    ])
        expect(said({ written: { ...GOOD, what } }).what).toBe(what)
    for (const body of ['Payments work again.', 'Your search works again.'])
        expect(said({ written: { ...GOOD, body } }).title).toBe(BUILT)
})

test('what is only said of the future is kept', () => {
    const ifNo = 'If you say no, we put nothing online.'
    expect(said({ written: { ...GOOD, ifNo } }).ifNo).toBe(ifNo)
})

test('a text written for a yes is not kept where it would be false', () => {
    const online = said({ written: GOOD, state: 'online' })
    expect(online.title).toBe(
        'Something that went wrong in your app is repaired.',
    )
    expect(online).toMatchObject({ advice: null, ifNo: '' })
    for (const state of ['refused', 'undone'] as const)
        expect(said({ written: GOOD, state })).toMatchObject({
            title: 'Your app does not have this change.',
            advice: null,
            ifNo: '',
        })
    expect(said({ written: GOOD, state: 'failed' }).title).toBe(
        'Your app is as it was.',
    )
    expect(said({ written: GOOD, doubted: true }).advice).toBeNull()
})

test('an update nobody would notice says it looks the same, and what it avoids', () => {
    const update = { kind: 'update', told: SAME } as const
    expect(said(update)).toMatchObject({
        title: 'It looks the same.',
        body: 'It keeps the ready-made parts of your app up to date, so it does not fall behind on fixes.',
        advice: 'yes',
    })
    expect(said({ ...update, written: GOOD })).toMatchObject({
        title: 'It looks the same.',
        body: 'The button will work again.',
    })
    expect(said({ ...update, doubted: true }).title).toBe(
        'It should look the same.',
    )
    expect(said({ kind: 'new' }).title).toBe('Your app gets something new.')
})

test('an update that changes what the pictures show never says it looks the same', () => {
    for (const state of ['ready', 'online'] as const)
        for (const written of [undefined, GOOD]) {
            const says = said({
                kind: 'update',
                state,
                differs: true,
                written,
            })
            expect(says.title).toBe('Something on your page looks different.')
            expect(says.body).toContain('compare the two pictures')
            expect(says.advice).toBeNull()
        }
})
