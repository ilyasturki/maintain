import type { Finding } from '../core/finding.ts'
import template from './prompts/fix.md' with { type: 'text' }
import { render } from './run.ts'

export type FixPrompt = {
    finding: Finding
    verify: string
    paths: string[]
    failure?: string
    previous?: string
}

const block = (tag: string, text: string | undefined): string =>
    text ? `<${tag}>\n${text}\n</${tag}>\n\n` : ''

export function fixPrompt(input: FixPrompt): string {
    const { finding } = input
    return render(template, {
        app: finding.appId,
        detector: finding.detector,
        kind: finding.kind,
        severity: finding.severity,
        title: finding.title,
        detail: finding.detail,
        evidence: JSON.stringify(finding.evidence),
        paths: input.paths.join(', '),
        verify: input.verify,
        failure: block('failure', input.failure),
        previous: block('previous', input.previous),
    })
}
