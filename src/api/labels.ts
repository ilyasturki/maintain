const PROOF_WORDS: Record<string, string> = {
    'gate:paths': 'the change touches only files it may touch',
    'gate:tests-kept': 'no test was removed or skipped',
    'gate:no-secret': 'no secret was added',
    'gate:proof': "the app's own tests still pass",
    'gate:detector-clean': 'the problem is no longer reported',
    'gate:no-new-findings': 'no new finding appeared',
    'gate:test-integrity': 'the tests were not weakened',
    install: 'dependencies installed',
    baseline: "the app's own tests passed before the change",
    'baseline:ci': 'the default branch was green before the change',
    agent: 'the agent finished its work',
    apply: 'the change was applied',
    publish: 'the branch was pushed',
    'pr-checks': 'the pull request checks',
}

export function sentence(text: string): string {
    const spaced = text
        .replaceAll(/([a-z])([A-Z])/g, '$1 $2')
        .replaceAll(/[_:-]+/g, ' ')
        .trim()
    return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export function proofWords(name: string): string {
    const known = PROOF_WORDS[name]
    if (known) return known
    if (name.startsWith('repair:'))
        return `repaired: ${name.slice('repair:'.length).replaceAll('-', ' ')}`
    return name.replace(/^(gate|runner):/, '').replaceAll(/[_-]+/g, ' ')
}

export type ProofLike = { name: string; ok: boolean }

const word = (n: number) => `${n} ${n === 1 ? 'check' : 'checks'}`

export function checksLine(proofs: ProofLike[]): string {
    const failed = proofs.filter((proof) => !proof.ok).length
    if (proofs.length === 0) return 'No checks ran'
    if (failed === 0) return `${word(proofs.length)} passed`
    if (failed === proofs.length) return `${word(failed)} failed`
    return `${proofs.length - failed} of ${word(proofs.length)} passed`
}

const EVIDENCE_LABELS: Record<string, string> = {
    testCount: 'Test files',
    testFiles: 'Test files',
    leftOut: 'Left out',
    ageDays: 'Age in days',
    failedStep: 'Failed step',
    packageManager: 'Package manager',
    severityRule: 'Why this severity',
    severityRules: 'Why this severity',
    lockfile: 'Lockfile',
}

export function evidenceLabel(key: string): string {
    return EVIDENCE_LABELS[key] ?? sentence(key)
}

export const STATE_WORDS: Record<string, string> = {
    open: 'Open',
    queued: 'Waiting for its turn',
    fixing: 'Being fixed',
    proposed: 'Waiting for approval',
    merged: 'Merged',
    needs_you: 'Needs you',
    gave_up: 'The tool gave up',
    reverted: 'Reverted',
    dismissed: 'Dismissed',
    resolved: 'Resolved',
}

export const ACTOR_WORDS: Record<string, string> = {
    watcher: 'a watcher',
    runner: 'the tool',
    agent: 'an agent',
    user: 'you',
    daemon: 'the tool',
}
