import type { DiffSummary, Proof } from '../core/attempts.ts'
import type { Finding } from '../core/finding.ts'

export type BodyInput = {
    finding: Finding
    how: 'recipe' | 'agent'
    proofs: Proof[]
    diff: DiffSummary
    branch: string
    base: string
    hasWatch: boolean
    mergeNote: string
    summary: string | null
}

const cell = (text: string): string =>
    text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim().slice(0, 160)

export function prBody(input: BodyInput): string {
    const { finding, proofs, diff } = input
    const rows = proofs.map(
        (p) =>
            `| ${cell(p.name)} | ${p.ok ? 'pass' : 'FAIL'} | ${cell(p.detail)} |`,
    )
    const files = diff.files.map(
        (f) => `- \`${f.path}\` +${f.added} -${f.removed}`,
    )
    return [
        `## What was found`,
        '',
        `${finding.title} (${finding.severity}, detector \`${finding.detector}\`, finding \`${finding.id.slice(0, 8)}\`).`,
        '',
        finding.detail,
        '',
        `## The fix`,
        '',
        input.how === 'recipe' ?
            "Applied by the detector's deterministic recipe."
        :   `Written by an agent, then checked by code: ${input.summary ?? 'no summary'}`,
        '',
        `## Proofs`,
        '',
        '| Gate | Result | Detail |',
        '| --- | --- | --- |',
        ...rows,
        '',
        `## Diff`,
        '',
        `${diff.files.length} files, +${diff.total.added} -${diff.total.removed}`,
        ...files,
        '',
        `## Merge`,
        '',
        input.mergeNote,
        input.hasWatch ?
            'After a merge made by the tool, it watches the default branch CI and reverts by itself if that run turns red.'
        :   'This app has no CI, so nothing watches the default branch after a merge.',
        '',
        `## How to undo`,
        '',
        '`maintain undo '
            + finding.id.slice(0, 8)
            + '` reverts the merge, or revert the squash commit by hand.',
        '',
    ].join('\n')
}

export function commitMessage(finding: Finding): string {
    const title = finding.title.replace(/\s+/g, ' ').trim()
    const line = `fix(${finding.watcher}): ${title.charAt(0).toLowerCase()}${title.slice(1)}`
    const tag = ` [${finding.id.slice(0, 8)}]`
    return line.slice(0, 72 - tag.length).trimEnd() + tag
}
