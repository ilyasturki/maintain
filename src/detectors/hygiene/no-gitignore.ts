import type { Detector } from '../../core/detector.ts'
import type { Stack } from '../../core/types.ts'
import { trackedFiles } from '../ci/repo.ts'
import { GITIGNORES } from './gitignores.ts'

const ORDER: Stack[] = ['bun', 'node', 'rust', 'go', 'python', 'nix']

export function gitignoreTemplate(stacks: Stack[]): string {
    return ORDER.find((stack) => stacks.includes(stack)) ?? 'default'
}

export const noGitignore: Detector = {
    id: 'hygiene/no-gitignore',
    watcher: 'hygiene',
    title: 'Repository tracks a .gitignore',
    applies: () => true,
    async run(app, ctx) {
        if ((await trackedFiles(app, ctx, ['.gitignore'])).length > 0) return []
        if ((await trackedFiles(app, ctx)).length === 0) return []
        const template = gitignoreTemplate(app.stacks)
        return [
            {
                kind: 'no-gitignore',
                subject: '.gitignore',
                severity: 'low',
                title: 'No .gitignore at the repository root',
                detail: `${app.name} has no .gitignore, so build output and secrets can end up committed.`,
                evidence: { template },
                fix: 'deterministic',
                recipe: {
                    writes: [
                        {
                            path: '.gitignore',
                            content: GITIGNORES[template] as string,
                        },
                    ],
                    commands: [],
                    allowedPaths: ['.gitignore'],
                },
            },
        ]
    },
}
