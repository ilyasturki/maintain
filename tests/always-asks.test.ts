import { afterEach, expect, test } from 'bun:test'
import { changeOf } from '../src/api/change.ts'
import { isPlain } from '../src/api/sentences.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import type { Freedom } from '../src/core/types.ts'
import { alwaysAsks } from '../src/fix/always-asks.ts'
import { attemptFix } from '../src/fix/index.ts'
import { type World, makeWorld, staleVersion } from './fixkit.ts'

let w: World | null = null
afterEach(() => {
    w?.cleanup()
    w = null
})

const asked = (text: string, path = 'src/page.ts', title = 'A button broke') =>
    alwaysAsks({ title }, [path], [{ path, text }])

test.each([
    ['const total = cart.totalPrice', 'payments'],
    ['await stripe.confirmCardPayment(secret)', 'payments'],
    ['<input name="email">', 'personal details'],
    ['user.first_name', 'personal details'],
    ['<input name="phone">', 'personal details'],
    ['ALTER TABLE users ADD COLUMN phone TEXT', 'personal details'],
    ['const userPhone = form.value', 'personal details'],
    ['type User = { phone?: string }', 'personal details'],
    ['<label>Phone</label>', 'personal details'],
    ['const { emails, invoiceNumber } = user', 'payments and personal details'],
])('%s touches %s', (text, what) => {
    expect(asked(text)).toBe(
        `it touches ${what}, which always wait for your yes`,
    )
})

test('the place or the name of a change is enough, and other words are not', () => {
    expect(asked('a()', 'src/checkout/Button.tsx')).toContain('payments')
    expect(asked('a()', 'a.ts', 'The payment button is dead')).toContain(
        'payments',
    )
    expect(asked('uses: actions/checkout@v5', 'ci.yml')).toBeNull()
    expect(asked('"node_modules/stripe": {', 'package-lock.json')).toBeNull()
    expect(asked('const filename = headphones.display()')).toBeNull()
    for (const text of [
        '/* iPhone */ top: 0',
        '<p>Order by phone or in the shop</p>',
        '<div class="phone:hidden">',
        '$breakpoints: (phone: 480px)',
        'if (device === "phone") hideMenu()',
    ])
        expect(
            asked(text, 'menu.css', 'The menu is cut off on phones'),
        ).toBeNull()
})

const REPAIR = 'cat latest.txt > VERSION'

test.each([
    ['small', '', 'merged'],
    ['small', '; echo "pay()" > shop.ts', 'proposed'],
    ['everything', '; echo "pay()" > shop.ts', 'proposed'],
    ['small', '; echo "plain()" > welcome.ts', 'proposed'],
] as [Freedom, string, string][])(
    'a proven repair with freedom %s, and %p, ends %s',
    async (freedom, more, expected) => {
        w = await makeWorld({
            files: {
                'test.sh':
                    '#!/bin/sh\necho " $(ls tests/*.test.js | wc -l) pass"\n',
                'welcome.ts': 'send(user.email)\n',
            },
            detectors: [staleVersion(undefined, 'agent')],
        })
        setFreedom(
            w.db,
            w.ctx,
            setFocus(w.db, w.ctx, w.app, 'maintain'),
            freedom,
        )
        await w.scanAll()
        const id = w.findingId()
        w.stub.mode('success', REPAIR + more)
        const { status } = await attemptFix(w.env, id)
        expect(status).toBe(expected as typeof status)
        const { failure } = await changeOf(
            { ...w.env, version: '1' } as unknown as Parameters<
                typeof changeOf
            >[0],
            id,
        )
        if (expected === 'merged') return
        expect(failure?.sentence).toMatch(
            /^It did not go online by itself: it touches (payments|personal details), which always wait for your yes\.$/,
        )
        expect(isPlain(failure?.sentence ?? '')).toBe(true)
    },
)
