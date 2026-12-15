import { render } from '../agent/run.ts'
import type { Finding } from '../core/finding.ts'
import type { FixLimits } from '../core/policy.ts'
import type { ReviewSettings } from '../core/settings.ts'
import template from './prompts/build.md' with { type: 'text' }

export const BUILD_PROMPT_VERSION = /^<!-- version: (\d+) -->/.exec(
    template,
)?.[1]

export function buildLimits(
    limits: FixLimits,
    review: ReviewSettings,
): FixLimits {
    return {
        ...limits,
        maxChangedLines: review.maxBuildLines,
        maxFiles: Math.max(limits.maxFiles, 40),
    }
}

type Evidence = {
    file?: string
    lineStart?: number
    lineEnd?: number
    size?: string
}

export function buildPrompt(input: {
    finding: Finding
    dossier: string
    paths: string[]
    verify: string
}): string {
    const { finding } = input
    const evidence = (finding.evidence ?? {}) as Evidence
    const why = finding.detail.split('\n\n')[0] ?? finding.detail
    return render(template.replace(/^<!-- version: \d+ -->\n/, ''), {
        app: finding.appId,
        title: finding.title,
        why,
        place:
            evidence.file ?
                `${evidence.file}:${evidence.lineStart}-${evidence.lineEnd}`
            :   'not given',
        size: evidence.size ?? 'unknown',
        dossier: input.dossier,
        paths: input.paths.join(', '),
        verify: input.verify,
    })
}
