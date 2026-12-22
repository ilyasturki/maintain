import { isPlain } from '../api/sentences.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { type LiveKind, recordRunEvent } from '../core/live.ts'
import type { Json } from '../core/types.ts'
import type { EngineEvent } from './engine.ts'

// Shared by every run, so that one page never gets more than two of these a second.
const GAP_MS = 500
const DETAIL_CAP = 4_000

const ALIKE: Record<string, string> = {
    login: 'sign-in',
    signin: 'sign-in',
    auth: 'sign-in',
    signup: 'sign-up',
    register: 'sign-up',
}
// Framework file names that say nothing: the folder above says what it is.
const NAMELESS = /^\+?(index|page|layout|route|server|main|mod|app)$/i

function words(path: string): { words: string; test: boolean } {
    const parts = path.split('/').filter((part) => part && part !== '..')
    const file = parts.pop() ?? ''
    const test =
        /\.(test|spec)\.|^tests?\.|^test_|_test\./.test(file)
        || parts.some((part) => /^(tests?|specs?|__tests__|e2e)$/.test(part))
    let name = file.replace(/(?!^)\..*$/, '').replace(/^test_|_test$/, '')
    while (NAMELESS.test(name) && parts.length > 0)
        name = (parts.pop() as string).replace(/^[([]|[)\]]$/g, '')
    const said = name
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .filter((word) => word && !/^(sign|log)$/i.test(word))
        .map((word) => ALIKE[word.toLowerCase()] ?? word.toLowerCase())
        .filter((word) => !/^(in|up)$/.test(word) || !/sign|log/i.test(name))
    if (/(sign|log)[-_ ]?in/i.test(name)) said.unshift('sign-in')
    if (/sign[-_ ]?up/i.test(name)) said.unshift('sign-up')
    return {
        words:
            NAMELESS.test(name) ? '' : [...new Set(said)].slice(0, 4).join(' '),
        test,
    }
}

export function thingAt(path: string): string {
    const file = path.split('/').at(-1) ?? ''
    if (
        /^(package(-lock)?\.json|.*\.lockb?|Cargo\.toml|go\.(mod|sum)|pyproject\.toml|requirements.*\.txt|flake\.nix)$/.test(
            file,
        )
    )
        return 'the list of building blocks'
    if (/^(README|CHANGELOG|LICENSE)\b|\.mdx?$/i.test(file))
        return 'the notes of the app'
    const { words: name, test } = words(path)
    if (test)
        return name && !/^tests?$/.test(name) ?
                `the ${name} checks`
            :   'the checks'
    if (/\.(json|ya?ml|toml|ini|env)$|\.config\.|^\./.test(file))
        return 'the settings'
    if (/\.(s?css|less)$/.test(file)) return 'the look of the app'
    if (!name) return 'the app’s files'
    const page =
        /\.(svelte|vue|tsx|jsx|astro|html)$/.test(file)
        && /(^|\/)(pages|routes|app|views|screens)\//.test(path)
    return `the ${name} ${page ? 'page' : 'part'}`
}

type Doing = 'check' | 'install' | 'build' | 'tidy' | 'look' | 'read' | 'other'

function doingOf(command: string): Doing {
    if (
        /\b(test|tests|check|vitest|jest|pytest|playwright|e2e)\b/.test(command)
    )
        return 'check'
    if (
        /\b(npm|pnpm|bun|yarn|cargo|pip|uv|go)\s+(i|install|add|ci|get|sync)\b/.test(
            command,
        )
    )
        return 'install'
    if (/\b(build|tsc|typecheck|compile)\b/.test(command)) return 'build'
    if (/\b(lint|oxlint|eslint|prettier|format|fmt|clippy)\b/.test(command))
        return 'tidy'
    if (/^\s*(cat|head|tail|sed -n|nl)\b/.test(command)) return 'read'
    if (/^\s*(rg|grep|find|ls|fd|tree|wc|git)\b/.test(command)) return 'look'
    return 'other'
}

const RUNNING: Record<Doing, string> = {
    check: 'Running the checks',
    install: 'Installing what the app needs',
    build: 'Building the app',
    tidy: 'Tidying the code',
    look: 'Looking around the app',
    read: 'Reading the app’s files',
    other: 'Working on the app',
}

const VERBS: Record<string, string> = {
    read: 'Reading',
    edit: 'Changing',
    write: 'Writing',
    delete: 'Removing',
}

function toolSentence(name: string, target: string | null): string {
    const tool = name.replace(/^mcp__\w+?__/, '').toLowerCase()
    if (tool === 'run' || tool === 'bash') {
        const command = target ?? ''
        const doing = doingOf(command)
        const file = command.trim().split(/\s+/).at(-1) ?? ''
        return doing === 'read' && /\.\w+$/.test(file) ?
                `Reading ${thingAt(file.replace(/['"]/g, ''))}`
            :   RUNNING[doing]
    }
    if (tool === 'glob' || tool === 'grep') return 'Looking around the app'
    const verb = VERBS[tool]
    if (!verb) return 'Working on the app'
    return `${verb} ${target ? thingAt(target) : 'the app’s files'}`
}

const said = (kind: LiveKind, sentence: string) => ({
    kind,
    sentence: isPlain(sentence) ? sentence : 'Working on the app',
})

export function sentenceOf(
    event: EngineEvent,
): { kind: LiveKind; sentence: string } | null {
    switch (event.type) {
        case 'started':
            return said('say', 'Getting to work')
        case 'say':
            return said('say', 'Thinking it through')
        case 'tool':
            return said('tool', toolSentence(event.name, event.target))
        case 'command': {
            const doing = doingOf(event.command)
            if (!event.exitCode) return null
            if (doing === 'check')
                return said('command', 'The checks found a problem')
            return doing === 'install' || doing === 'build' ?
                    said('command', 'That did not work, trying another way')
                :   null
        }
        case 'limit':
            return event.reached ?
                    said('limit', 'Your AI allowance is used up for now')
                :   null
        case 'done':
            return said(
                'done',
                event.ok ? 'Finished this part' : (
                    'Stopped before finishing this part'
                ),
            )
    }
}

const last = new WeakMap<Db, number>()

export type RunOf = {
    appId: string
    changeId: string | null
    runId: number
}

export function narrator(
    env: { db: Db; ctx: Ctx },
    run: RunOf,
): { hear(event: EngineEvent): void; close(): void } {
    const { db, ctx } = env
    let told = ''
    let waiting: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const drop = (): void => {
        clearTimeout(timer)
        waiting = null
    }
    const close = (): void => {
        const held = waiting
        drop()
        held?.()
    }
    return {
        close,
        hear(event) {
            const heard = sentenceOf(event)
            if (!heard) return
            const write = (): void => {
                if (heard.sentence === told) return
                told = heard.sentence
                const now = ctx.now()
                last.set(db, now.getTime())
                recordRunEvent(db, {
                    ...run,
                    ...heard,
                    ts: now.toISOString(),
                    detail: clipped(event),
                })
            }
            if (heard.kind === 'done' || heard.kind === 'limit') {
                close()
                write()
                return
            }
            const wait =
                (last.get(db) ?? -GAP_MS) + GAP_MS - ctx.now().getTime()
            drop()
            if (wait <= 0) return write()
            waiting = write
            timer = setTimeout(close, wait)
            timer.unref()
        },
    }
}

const clipped = (event: EngineEvent): Json => {
    const detail = event.type === 'done' ? { ...event, answer: null } : event
    return JSON.parse(
        JSON.stringify(detail, (_, value: unknown) =>
            typeof value === 'string' ? value.slice(0, DETAIL_CAP) : value,
        ),
    ) as Json
}
