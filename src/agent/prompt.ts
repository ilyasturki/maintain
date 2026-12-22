import type { Finding } from '../core/finding.ts'
import template from './prompts/fix.md' with { type: 'text' }
import { render } from './run.ts'
import { untrusted } from './untrusted.ts'

export type FixPrompt = {
    finding: Finding
    paths: string[]
    failure?: string
    previous?: string
    answered?: Answered | null
}

export type Answered = { text: string; answer: string | null }

export const answerBlock = (answered?: Answered | null): string =>
    answered?.answer ?
        `The owner answered a question you asked before. Follow the answer.\n<question>\n${untrusted(answered.text, 2000)}\n</question>\nAnswer: ${untrusted(answered.answer, 2000)}\n\n`
    :   ''

const block = (tag: string, text: string | undefined): string =>
    text ? `<${tag}>\n${untrusted(text, 6000)}\n</${tag}>\n\n` : ''

export function fixPrompt(input: FixPrompt): string {
    const { finding } = input
    return render(template, {
        app: untrusted(finding.appId, 200),
        detector: untrusted(finding.detector, 200),
        kind: untrusted(finding.kind, 200),
        severity: finding.severity,
        title: untrusted(finding.title, 400),
        detail: untrusted(finding.detail, 4000),
        evidence: untrusted(JSON.stringify(finding.evidence), 4000),
        paths: untrusted(input.paths.join(', '), 2000),
        failure: block('failure', input.failure),
        previous: block('previous', input.previous),
        answered: answerBlock(input.answered),
    })
}
