import { expect, test } from 'bun:test'
import { sentenceOf } from '../src/agent/narrate.ts'

const said = (command: string): string | undefined =>
    sentenceOf({ type: 'tool', name: 'run', target: command })?.sentence

const failed = (command: string, exitCode = 1): string | null =>
    sentenceOf({ type: 'command', command, exitCode })?.sentence ?? null

test('reading or searching a test file is reading or searching', () => {
    expect(said('cat test/a.test.js')).toBe('Reading the a checks')
    expect(said('cat src/split.js && cat test/split.test.js')).toBe(
        'Reading the app’s files',
    )
    expect(said('sed -n 1,80p test/split.test.js')).toBe(
        'Reading the split checks',
    )
    for (const command of [
        'rg -n split src test',
        'grep -rn check src',
        'git diff --check',
        'ls tests',
        "rg 'npm test|jest' src | head -5",
        'find . -name "*.test.js"',
    ])
        expect([command, said(command)]).toEqual([
            command,
            'Looking around the app',
        ])
})

test('running the checks is said only of a test, lint, type or build command', () => {
    for (const command of [
        'bun test tests/cart.test.ts',
        'npm test',
        'npm run lint',
        'pnpm run typecheck',
        'yarn test:unit',
        'cd web && CI=1 npx vitest run | tail -20',
        'tsc --noEmit',
        'cargo clippy',
        'node --test',
        'sh test.sh',
        'prettier --check .',
    ])
        expect([command, said(command)]).toEqual([
            command,
            'Checking that the app still works',
        ])
    expect(said('npm run build')).toBe('Building the app')
    expect(said('npm ci')).toBe('Installing what the app needs')
    expect(said('prettier --write src/check.ts')).toBe('Tidying the code')
    expect(said('node scripts/check-mail.js --send')).toBe('Working on the app')
    expect(said('node src/test-data.js')).toBe('Working on the app')
    expect(said('echo "run the tests"')).toBe('Working on the app')
})

test('a chain is named by what it mainly does', () => {
    expect(said('npm ci && npm test')).toBe('Checking that the app still works')
    expect(said('ls && cat src/cart.js')).toBe('Reading the cart part')
})

test('only a failed test, lint or type command says the checks found a problem', () => {
    expect(failed('rg -n TODO test')).toBeNull()
    expect(failed('grep -rn check src')).toBeNull()
    expect(failed('ls tests', 2)).toBeNull()
    expect(failed('cat test/a.test.js')).toBeNull()
    expect(failed('npm test | grep -c fail')).toBeNull()
    expect(failed('npm test && grep -q ok out.txt')).toBeNull()
    expect(failed('npm test; rg TODO src')).toBeNull()
    expect(failed('jest', 127)).toBeNull()
    for (const command of [
        'npm test',
        'cd web && npm run lint',
        'set -o pipefail; bun test 2>&1 | tail -40',
    ])
        expect([command, failed(command)]).toEqual([
            command,
            'The checks found a problem',
        ])
    expect(failed('npm run build')).toBe(
        'That did not work, trying another way',
    )
})

test('what a heredoc writes is not what ran', () => {
    expect(said('cat > README.md <<EOF\nnpm test\nnpm run build\nEOF')).toBe(
        'Working on the app',
    )
    expect(said("cat <<'END' > notes\nnpm ci\nEND\nnpm test")).toBe(
        'Checking that the app still works',
    )
    expect(said('grep x <<<"npm test"')).toBe('Looking around the app')
})

test('a command in a group, a loop or a condition is seen', () => {
    for (const command of [
        '(cd web && npm test)',
        'for d in a b; do npm test; done',
        'if npm test; then echo ok; fi',
        '{ npm test; } 2>&1',
    ])
        expect([command, said(command)]).toEqual([
            command,
            'Checking that the app still works',
        ])
})
