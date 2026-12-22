export type Doing =
    'check' | 'build' | 'install' | 'tidy' | 'other' | 'read' | 'look'

const MAINLY: Doing[] = [
    'check',
    'build',
    'install',
    'tidy',
    'other',
    'read',
    'look',
]

type Command = { words: string[]; piped: string[]; ends: boolean }

// What a heredoc feeds a program is text, not commands.
function withoutHeredocs(line: string): string {
    const kept: string[] = []
    const waiting: string[] = []
    for (const part of line.split('\n')) {
        if (waiting.length > 0) {
            if (part.trim() === waiting[0]) waiting.shift()
            continue
        }
        kept.push(part)
        for (const [, , end] of part.matchAll(
            /(?<!<)<<-?\s*(["']?)([A-Za-z_]\w*)\1/g,
        ))
            waiting.push(end as string)
    }
    return kept.join('\n')
}

// Splits on the shell's operators outside quotes. A pipeline is named by its first program,
// and `piped` keeps its last one, whose exit code the shell reports.
function commandsOf(line: string): Command[] {
    const found: Command[] = []
    let words: string[] = []
    let first: string[] | null = null
    let word: string | null = null
    let quote = ''
    const push = (): void => {
        if (word !== null) words.push(word)
        word = null
    }
    const cut = (pipe: boolean, ends: boolean): void => {
        push()
        if (pipe) first ??= words
        else if (words.length > 0 || first) {
            found.push({ words: first ?? words, piped: words, ends })
            first = null
        }
        words = []
    }
    line = withoutHeredocs(line)
    for (let i = 0; i < line.length; i++) {
        const c = line[i] as string
        const next = line[i + 1]
        if (quote) {
            if (c === quote) quote = ''
            else if (c === '\\' && quote === '"' && next)
                word = (word ?? '') + line[++i]
            else word = (word ?? '') + c
        } else if (c === "'" || c === '"') {
            quote = c
            word ??= ''
        } else if (c === '\\' && next) word = (word ?? '') + line[++i]
        else if (c === ' ' || c === '\t') push()
        else if (c === '(' && word === null) continue
        else if (c === ')') push()
        else if (c === '&' && (line[i - 1] === '>' || next === '>'))
            word = (word ?? '') + c
        else if (c === '|' && next !== '|') cut(true, false)
        else if (c === ';' || c === '\n') cut(false, true)
        else if (c === '&' || c === '|') {
            if (next === c) i++
            cut(false, false)
        } else word = (word ?? '') + c
    }
    cut(false, true)
    return found
}

const NEUTRAL = new Set(
    'cd echo printf export set pwd true false sleep source . unset test [ exit wait for fi done esac case }'.split(
        ' ',
    ),
)
const KEYWORDS = new Set('if then elif else while until do ! {'.split(' '))
const WRAPPERS = new Set(['env', 'time', 'nice', 'nohup', 'command', 'sudo'])
const RUNNERS = new Set([
    'npx',
    'bunx',
    'pnpx',
    'xargs',
    'stdbuf',
    'setsid',
    'corepack',
])
const READ = new Set(['cat', 'head', 'tail', 'nl', 'less', 'more', 'bat'])
const LOOK = new Set(
    'rg grep find ls fd tree wc git stat du which file diff jq'.split(' '),
)
const CHECKERS = new Set(
    'jest vitest pytest mocha ava tap rspec phpunit tsc vue-tsc svelte-check mypy pyright shellcheck'.split(
        ' ',
    ),
)
const LINTERS = new Set(['eslint', 'oxlint', 'stylelint', 'ruff', 'biome'])
const FORMATTERS = new Set(['prettier', 'gofmt', 'rustfmt', 'dprint', 'black'])
const MANAGERS = new Set(['npm', 'pnpm', 'bun', 'yarn'])

const fixes = (args: string[]): boolean =>
    args.some((a) => a === '--fix' || a === '--write')

const CHECK_NAME =
    /^(tests?|checks?|lint|type-?check|types|tsc|e2e|verify|validate|format:check|fmt:check)(:|$|[-_](unit|e2e|integration|all|ci|types)$)|[:_-](tests?|checks?|lint)$/

function scriptDoing(name: string): Doing {
    if (/(^|[:_-])(fix|write)$|^(format|fmt)$/.test(name)) return 'tidy'
    if (CHECK_NAME.test(name)) return 'check'
    if (/^(build|compile)([:_-]|$)/.test(name)) return 'build'
    if (/^(format|fmt|prettier)([:_-]|$)/.test(name)) return 'tidy'
    return 'other'
}

const fileDoing = (path: string): Doing =>
    /\.(test|spec)\.\w+$/.test(path) ? 'check' : (
        scriptDoing(
            path.replace(/^.*\//, '').replace(/\.(sh|bash|py|[cm]?[jt]s)$/, ''),
        )
    )

function doingOfWords(words: string[]): Doing | null {
    let at = 0
    while (/^\w+=/.test(words[at] ?? '')) at++
    const program = (words[at] ?? '').replace(/^.*\//, '')
    const args = words.slice(at + 1)
    const sub = args.find((a) => !a.startsWith('-')) ?? ''
    const after = (from: number): Doing | null => doingOfWords(args.slice(from))
    const has = (...flags: string[]): boolean =>
        flags.some((flag) => args.includes(flag))

    if (!program || NEUTRAL.has(program)) return null
    if (KEYWORDS.has(program)) return after(0)
    if (WRAPPERS.has(program) || RUNNERS.has(program))
        return after(Math.max(0, args.indexOf(sub)))
    if (program === 'timeout') return after(args.indexOf(sub) + 1)
    if (/^(ba|z|da)?sh$/.test(program)) {
        const flag = args.findIndex((a) => /^-\w*c$/.test(a))
        if (flag >= 0) return mainOf(commandsOf(args[flag + 1] ?? ''))
        return sub ? fileDoing(sub) : 'other'
    }
    if (words[at]?.startsWith('./')) return fileDoing(program)
    if (READ.has(program))
        return args.some((a) => /^1?>(?!&)/.test(a)) ? 'other' : 'read'
    if (program === 'sed')
        return has('-n') && !args.some((a) => a.startsWith('-i')) ?
                'read'
            :   'other'
    if (LOOK.has(program)) return 'look'
    if (CHECKERS.has(program)) return 'check'
    if (LINTERS.has(program))
        return fixes(args) || sub === 'format' ? 'tidy' : 'check'
    if (FORMATTERS.has(program))
        return has('--check', '-c', '-l') ? 'check' : 'tidy'
    if (MANAGERS.has(program)) {
        const rest = args.slice(args.indexOf(sub) + 1)
        if (/^(i|install|add|ci)$/.test(sub)) return 'install'
        if (sub === 'x' || sub === 'exec' || sub === 'dlx')
            return doingOfWords(rest)
        if (sub === 'run' || sub === 'run-script') {
            const name = rest.find((a) => !a.startsWith('-')) ?? ''
            return fixes(rest) ? 'tidy' : scriptDoing(name)
        }
        if (/\.[cm]?[jt]sx?$/.test(sub)) return 'other'
        return fixes(args) ? 'tidy' : scriptDoing(sub)
    }
    if (program === 'node')
        return (
            has('--test', '--check') ? 'check'
            : sub ? fileDoing(sub)
            : 'other'
        )
    if (/^python[\d.]*$/.test(program)) {
        const module = args.indexOf('-m')
        if (module >= 0) return after(module + 1)
        return sub ? fileDoing(sub) : 'other'
    }
    if (program === 'playwright') return sub === 'test' ? 'check' : 'install'
    if (/^(vite|next|astro|nuxt|remix|webpack|rollup|esbuild)$/.test(program))
        return sub === 'build' || /^(webpack|rollup|esbuild)$/.test(program) ?
                'build'
            :   'other'
    if (program === 'cargo') {
        if (/^(test|check|clippy|nextest)$/.test(sub)) return 'check'
        if (sub === 'fmt') return has('--check') ? 'check' : 'tidy'
        if (/^(add|fetch|install|update)$/.test(sub)) return 'install'
        return sub === 'build' ? 'build' : 'other'
    }
    if (program === 'go') {
        if (sub === 'test' || sub === 'vet') return 'check'
        if (sub === 'fmt') return 'tidy'
        if (sub === 'get' || sub === 'mod') return 'install'
        return sub === 'build' ? 'build' : 'other'
    }
    if (program === 'make' || program === 'just')
        return sub ? scriptDoing(sub) : 'build'
    if (program === 'nix')
        return (
            sub === 'flake' && has('check') ? 'check'
            : sub === 'build' ? 'build'
            : 'other'
        )
    if (program === 'deno')
        return /^(test|check|lint)$/.test(sub) ? 'check' : 'other'
    if (program === 'uv' || program === 'poetry')
        return (
            sub === 'run' ? after(args.indexOf(sub) + 1)
            : /^(sync|add|lock|install)$/.test(sub) ? 'install'
            : 'other'
        )
    if (/^pip3?$/.test(program)) return 'install'
    return 'other'
}

function mainOf(commands: Command[]): Doing | null {
    const found = new Set(commands.flatMap((c) => doingOfWords(c.words) ?? []))
    return MAINLY.find((doing) => found.has(doing)) ?? null
}

export const doingOf = (line: string): Doing =>
    mainOf(commandsOf(line)) ?? 'other'

// The files a line reads, in order.
export function readsOf(line: string): string[] {
    return commandsOf(line).flatMap(({ words }) => {
        if (doingOfWords(words) !== 'read') return []
        return words
            .slice(1)
            .filter(
                (w) => !/^-|^\d+(,\d+)?p?$|[<>]/.test(w) && /\.\w+$/.test(w),
            )
    })
}

// Whether the exit code of the whole line can only be a check's own: what runs after the
// last `;` is all checks, and no search at the end of a pipe decides it.
export function failedCheck(line: string, exitCode: number): boolean {
    if (exitCode === 126 || exitCode === 127) return false
    const commands = commandsOf(line)
    const from = commands.slice(0, -1).findLastIndex((c) => c.ends) + 1
    const deciding = commands
        .slice(from)
        .filter((c) => doingOfWords(c.words) !== null)
    return (
        deciding.length > 0
        && deciding.every(
            (c) =>
                doingOfWords(c.words) === 'check'
                && !/^(grep|rg|diff|test|\[)$/.test(c.piped[0] ?? ''),
        )
    )
}
