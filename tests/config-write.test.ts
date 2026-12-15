import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { ConfigError } from '../src/core/errors.ts'
import { setConfigKeys, writeConfigKeys } from '../src/core/config-write.ts'

const parse = (text: string): unknown => Bun.TOML.parse(text)

test('a new table is added at the end and the file stays valid', () => {
    const text = setConfigKeys('[policy]\nmode = "auto"\n', ['web'], {
        baseUrl: 'http://127.0.0.1:4680',
    })
    expect(parse(text)).toEqual({
        policy: { mode: 'auto' },
        web: { baseUrl: 'http://127.0.0.1:4680' },
    })
})

test('an existing table gets the key inside it, never a second table', () => {
    const before =
        '# mine\n[web]\ntoken = "/run/token"\n\n[notify]\ndigestHour = 7\n'
    const text = setConfigKeys(before, ['web'], {
        baseUrl: 'https://m.example.com',
    })
    expect(text.match(/^\[web\]/gm)).toHaveLength(1)
    expect(text).toContain('# mine')
    expect(parse(text)).toEqual({
        web: { token: '/run/token', baseUrl: 'https://m.example.com' },
        notify: { digestHour: 7 },
    })
})

test('an existing key is replaced, not repeated', () => {
    const text = setConfigKeys(
        '[web]\nbaseUrl = "http://old.example.com"\n',
        ['web'],
        {
            baseUrl: 'https://new.example.com',
        },
    )
    expect(parse(text)).toEqual({ web: { baseUrl: 'https://new.example.com' } })
})

test('a nested table is found by its full name and quotes in values are escaped', () => {
    const value = 'https://hooks.example.com/a"b\\c'
    const before =
        '[notify]\ndigestHour = 8\n[notify.ntfy]\nurl = "https://ntfy.example.com"\ntopic = "t"\n'
    const text = setConfigKeys(before, ['notify', 'webhook'], { url: value })
    expect(parse(text)).toEqual({
        notify: {
            digestHour: 8,
            ntfy: { url: 'https://ntfy.example.com', topic: 't' },
            webhook: { url: value },
        },
    })
})

test('a table written as an inline table or dotted key is edited, not duplicated', () => {
    const inline = setConfigKeys('web = { token = "/t" }\n', ['web'], {
        baseUrl: 'https://a.example.com',
    })
    expect(parse(inline)).toEqual({
        web: { token: '/t', baseUrl: 'https://a.example.com' },
    })
    const dotted = setConfigKeys('web.token = "/t"\n', ['web'], {
        baseUrl: 'https://a.example.com',
    })
    expect(parse(dotted)).toEqual({
        web: { token: '/t', baseUrl: 'https://a.example.com' },
    })
})

test('a file that is not valid TOML is refused and left alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-cw-'))
    try {
        writeFileSync(join(dir, 'config.toml'), '[web\nbroken')
        expect(() =>
            writeConfigKeys(dir, ['web'], { baseUrl: 'https://a.example.com' }),
        ).toThrow(ConfigError)
        expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(
            '[web\nbroken',
        )
    } finally {
        rmSync(dir, { recursive: true })
    }
})
