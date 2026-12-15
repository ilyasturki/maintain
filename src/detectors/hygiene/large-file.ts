import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { git } from './git.ts'

export const LARGE_BYTES = 10 * 1024 * 1024

export const largeFile: Detector = {
    id: 'hygiene/large-file',
    watcher: 'hygiene',
    title: 'No large tracked files',
    applies: () => true,
    async run(app, ctx) {
        const out = await git(ctx, app, ['ls-tree', '-r', '-l', '-z', 'HEAD'])
        if (!out) return []
        const found: RawFinding[] = []
        for (const entry of out.split('\0')) {
            const match = /^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/s.exec(entry)
            if (!match) continue
            const bytes = Number(match[1])
            const path = match[2] as string
            if (bytes <= LARGE_BYTES) continue
            found.push({
                kind: 'large-file',
                subject: path,
                severity: 'low',
                title: `${path} is ${(bytes / 1024 / 1024).toFixed(1)} MiB`,
                detail: `${path} is tracked and bigger than 10 MiB: every clone carries it forever.`,
                evidence: { path, bytes },
                fix: 'none',
            })
        }
        return found.toSorted((a, b) => a.subject.localeCompare(b.subject))
    },
}
