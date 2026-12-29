import { expect, test } from 'bun:test'
import { type Told, headlineOf } from '../src/api/headline.ts'
import type { Ai } from '../src/api/product.ts'
import { whenOf } from '../src/api/when.ts'
import { outage } from '../ui/src/lib/headline.ts'
import {
    at,
    day,
    lasting,
    limitLine,
    payLine,
    stop,
} from '../ui/src/lib/words.ts'

const NOW = new Date(2026, 2, 11, 12, 0).getTime()
const from = (days: number, hours = 0): string =>
    new Date(2026, 2, 11 + days, 12 + hours).toISOString()

const ai: Ai = {
    engine: 'claude',
    installed: true,
    model: 'sonnet',
    connected: true,
    billing: 'plan',
    keyGiven: false,
    plan: 'max',
    account: null,
    usedPercent: 10,
    stopAtPercent: 60,
    dailyUsd: null,
    spentTodayUsd: null,
    resetsAt: null,
    problem: null,
    note: null,
}

test('the headline never says running when it is not', () => {
    const said = (told: Partial<Told>, about: Partial<Ai> = {}) =>
        headlineOf(
            {
                dry: false,
                running: true,
                paused: false,
                reason: null,
                sentence: 'Running, nothing to do right now',
                next: null,
                until: null,
                held: null,
                engine: 'Claude',
                spare: null,
                separation: null,
                startWith: './dist/maintain start',
                ...told,
                ai: { ...ai, ...about },
            },
            whenOf({ twelve: false }),
            NOW,
        )
    expect(said({}).head).toBe('Running.')
    expect(
        said(
            { reason: 'no-ai', spare: 'Codex' },
            {
                problem: {
                    sentence: 'Signed out',
                    command: 'claude auth login',
                },
            },
        ).line,
    ).toBe(
        'What needs an AI waits. Switch to Codex, or run this in a terminal:',
    )
    expect(
        said(
            { reason: 'no-ai', spare: 'ChatGPT' },
            { problem: { sentence: 'Signed out', command: null } },
        ).line,
    ).toBe('What needs an AI waits. Signed out. Or switch to ChatGPT.')
    expect(said({ running: false, paused: true })).toMatchObject({
        head: 'Stopped.',
        command: './dist/maintain start',
    })
    expect(said({ running: false, startWith: null })).toEqual({
        head: 'Stopped.',
        line: 'Nothing is being done. The person who hosts it can start it again, and it goes on where it was.',
        command: null,
    })
    expect(said({ paused: true })).toMatchObject({
        head: 'Paused by you.',
        command: null,
    })
    expect(
        said(
            { reason: 'limit', until: from(1, -12) },
            { dailyUsd: 5, spentTodayUsd: 5.2 },
        ),
    ).toMatchObject({
        head: 'Claude is stopped until tomorrow.',
        line: 'It reached today’s $5 limit for your key. Your apps stay online.',
    })
    expect(
        said({
            reason: 'spent',
            sentence: "Today's tries are used up, goes on tomorrow at 00:00",
        }),
    ).toMatchObject({
        head: 'Running.',
        line: "Today's tries are used up, goes on tomorrow at 00:00.",
    })
    expect(said({ reason: 'blocked' }).head).toBe('No change can be made yet.')
    expect(
        said(
            { reason: 'no-ai' },
            {
                connected: false,
                problem: {
                    sentence: 'Claude is signed out',
                    command: 'claude auth login',
                },
            },
        ),
    ).toMatchObject({
        head: 'Claude is not connected.',
        command: 'claude auth login',
    })
    const until = from(2)
    const wrong = { at: from(1), projectId: 'x', sentence: 'Next for X: y' }
    expect(
        said({ reason: 'limit', next: wrong }, { resetsAt: from(4) }),
    ).toMatchObject({
        head: 'Claude is stopped.',
        line: 'It reached the limit of your account and goes on as soon as it can. Your apps stay online.',
    })
    expect(
        said({ held: "Today's 20 tries are used up, goes on at 3" }).line,
    ).toBe("Today's 20 tries are used up, goes on at 3.")
    expect(said({ reason: 'limit', until }, { usedPercent: 60 })).toMatchObject(
        {
            head: 'Claude is stopped until Friday.',
            line: '60% of your plan’s week is used, the most you allow. Your apps stay online.',
        },
    )
    expect(
        said({ reason: 'limit', until }, { usedPercent: 40 }).line,
    ).toStartWith('It reached the limit of your account.')
    expect(
        said({
            next: {
                at: from(1),
                projectId: 'shop',
                sentence: 'It looks for problems in Shop',
            },
        }).line,
    ).toMatch(/^It looks for problems in Shop tomorrow at 12:00/)
})

test('an outage says what the page shows and never that it runs', () => {
    expect(outage('service', NOW, NOW, 'bun cli.ts start')).toMatchObject({
        head: 'Maintain no longer answers.',
        command: 'bun cli.ts start',
    })
    expect(outage('service', NOW, NOW, null)).toMatchObject({
        line: expect.stringContaining('The person who hosts it can start it'),
        command: null,
    })
    const unknown = outage('service', null, NOW, undefined)
    expect(unknown.command).toBeNull()
    expect(unknown.line).not.toContain('hosts')
    expect(outage('network', null, NOW, null)).toMatchObject({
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
    expect(whenOf({ twelve: false }).until(from(2), NOW)).toBe('until Friday')
    expect(lasting(from(0), NOW)).toBe('just started')
    expect(lasting(from(0, -3), NOW + 5 * 60_000)).toBe('3 h 5 min')
    expect(lasting(from(0, 1), NOW)).toBe('just started')
})

test('sentences are put together without a double stop', () => {
    expect(stop('Is it done?')).toBe('Is it done?')
    expect(stop('Done ')).toBe('Done.')
})

test('what the AI costs is said only when it is known', () => {
    expect(payLine({ billing: null, plan: null })).toBe('')
    expect(payLine({ billing: 'plan', plan: 'max' })).toContain('nothing more')
    expect(payLine({ billing: 'key', plan: null })).toContain('as you use it')
})

test('the limit is one sentence that holds for one app and for fifteen', () => {
    expect(limitLine(ai)).toBe(
        'For all your apps together, Claude stops once 60% of your plan’s week is used.',
    )
    expect(limitLine({ ...ai, engine: 'codex', dailyUsd: 7.5 })).toBe(
        'For all your apps together, ChatGPT stops for the day at $7.50.',
    )
})
