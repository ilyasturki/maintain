import { expect, test } from 'bun:test'
import type { Home, Status } from '../src/api/product.ts'
import { headline, outage, visit } from '../ui/src/lib/headline.ts'
import { posterOf } from '../ui/src/lib/poster.ts'
import {
    at,
    day,
    lasting,
    needing,
    small,
    stop,
    until,
} from '../ui/src/lib/words.ts'

const NOW = new Date(2026, 2, 11, 12, 0).getTime()
const from = (days: number, hours = 0): string =>
    new Date(2026, 2, 11 + days, 12 + hours).toISOString()

const homeWith = (status: Partial<Status>, ai: Partial<Home['ai']> = {}) =>
    ({
        now: from(0),
        status: {
            running: true,
            paused: false,
            sentence: 'Running, nothing to do right now',
            now: [],
            next: null,
            stoppedBecause: null,
            ...status,
        },
        ai: {
            engine: 'claude',
            connected: true,
            usedPercent: 10,
            stopAtPercent: 60,
            dailyUsd: null,
            resetsAt: null,
            problem: null,
            ...ai,
        },
        needsYou: [],
        apps: [{ id: 'shop', name: 'Shop' }],
        done: [],
        doneSince: from(0),
    }) as unknown as Home

test('the headline never says running when it is not', () => {
    const said = (status: Partial<Status>, ai: Partial<Home['ai']> = {}) =>
        headline(homeWith(status, ai), NOW)
    expect(said({}).head).toBe('Running.')
    expect(said({ running: false, paused: true })).toMatchObject({
        head: 'Stopped.',
        command: 'maintain start',
    })
    expect(said({ paused: true })).toMatchObject({
        head: 'Paused by you.',
        resume: true,
    })
    expect(
        said(
            { stoppedBecause: 'limit' },
            { dailyUsd: 5, spentTodayUsd: 5.2, resetsAt: from(1, -12) },
        ),
    ).toMatchObject({
        head: 'Claude is stopped until tomorrow.',
        line: 'It reached today’s $5 limit for your key. Your apps stay online.',
    })
    expect(
        said({
            stoppedBecause: 'spent',
            sentence: "Today's tries are used up, goes on tomorrow at 00:00",
        }),
    ).toMatchObject({
        head: 'Running.',
        line: "Today's tries are used up, goes on tomorrow at 00:00.",
    })
    expect(said({ stoppedBecause: 'blocked' }).head).toBe(
        'No change can be made yet.',
    )
    expect(
        said({ stoppedBecause: 'no-ai' }, {
            connected: false,
            problem: {
                sentence: 'Claude is signed out',
                command: 'claude auth login',
            },
        } as Partial<Home['ai']>),
    ).toMatchObject({
        head: 'Claude is not connected.',
        command: 'claude auth login',
    })
    const next = { at: from(2), projectId: null, sentence: 'Claude goes on' }
    expect(
        said({ stoppedBecause: 'limit', next }, { usedPercent: 60 }),
    ).toMatchObject({
        head: 'Claude is stopped until Friday.',
        line: 'It used the 60% of your week you allow. Your apps stay online.',
    })
    expect(
        said({ stoppedBecause: 'limit', next }, { usedPercent: 40 }).line,
    ).toStartWith('It reached the limit of your account.')
    expect(
        said({
            next: {
                at: from(1),
                projectId: 'shop',
                sentence: 'Look over Shop',
            },
        }).line,
    ).toMatch(/^Next, Shop tomorrow at 12:00/)
})

test('an outage says what the page shows and never that it runs', () => {
    expect(outage('service', NOW, NOW)).toMatchObject({
        head: 'Maintain no longer answers.',
        command: 'maintain start',
    })
    expect(outage('network', null, NOW)).toMatchObject({
        head: 'No connection.',
        line: 'This page goes on by itself once you are back online.',
        command: null,
    })
})

test('moments read the way people say them', () => {
    expect(day(from(0), NOW)).toBe('today')
    expect(day(from(-1), NOW)).toBe('yesterday')
    expect(day(from(3), NOW)).toBe('Saturday')
    expect(day(from(30), NOW)).toBe('10 Apr')
    expect(at(from(0), NOW)).toBe('in a moment')
    expect(until(from(2), NOW)).toBe('until Friday')
    expect(visit(from(-1), NOW)).toBe('Done since yesterday')
    expect(lasting(from(0), NOW)).toBe('just started')
    expect(lasting(from(0, -3), NOW + 5 * 60_000)).toBe('3 h 5 min')
    expect(lasting(from(0, 1), NOW)).toBe('just started')
})

test('sentences are put together without a double stop or a lost capital', () => {
    expect([0, 1, 3, 12].map(needing)).toEqual([
        'Nothing needs you.',
        'One thing needs you.',
        'Three things need you.',
        '12 things need you.',
    ])
    expect(stop('Is it done?')).toBe('Is it done?')
    expect(stop('Done ')).toBe('Done.')
    expect(small('The app installs')).toBe('the app installs')
    expect(small('PDF export works')).toBe('PDF export works')
})

test('an app without a picture keeps its own window, whatever its name', () => {
    expect(posterOf('Garden Diary')).toEqual(posterOf('Garden Diary'))
    expect(posterOf('Garden Diary').letters).toBe('GD')
    expect(posterOf('lunchbox').letters).toBe('Lu')
    expect(posterOf('🎈').letters).toBe('?')
    expect(posterOf('étoile').letters).toBe('Ét')
    const looks = Array.from({ length: 40 }, (_unused, i) => {
        const { shape, ground } = posterOf(`App number ${i}`)
        return `${shape} ${ground}`
    })
    expect(new Set(looks).size).toBeGreaterThan(20)
})
