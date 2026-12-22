import { untrusted } from '../agent/untrusted.ts'
import { type Situation, situation } from '../agent/prompt.ts'
import { render } from '../agent/run.ts'
import type { Finding } from '../core/finding.ts'
import type { FixLimits } from '../core/policy.ts'
import type { ReviewSettings } from '../core/settings.ts'
import template from './prompts/build.md' with { type: 'text' }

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

export function buildPrompt(
    input: Situation & {
        finding: Finding
        asked?: string | null
        dossier: string
    },
): string {
    const { finding } = input
    const evidence = (finding.evidence ?? {}) as Evidence
    const why = input.asked ?? finding.detail.split('\n\n')[0] ?? finding.detail
    return render(template.replace(/^<!-- version: \d+ -->\n/, ''), {
        app: untrusted(finding.appId, 200),
        title: untrusted(finding.title, 400),
        why: untrusted(why, 4000),
        place: untrusted(
            evidence.file ?
                `${evidence.file}:${evidence.lineStart}-${evidence.lineEnd}`
            :   'not given',
            400,
        ),
        size: untrusted(evidence.size ?? 'unknown', 100),
        dossier: untrusted(input.dossier, 80_000),
        ...situation(input),
    })
}
