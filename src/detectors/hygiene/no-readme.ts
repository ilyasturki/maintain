import type { Detector } from '../../core/detector.ts'

export const noReadme: Detector = {
    id: 'hygiene/no-readme',
    watcher: 'hygiene',
    title: 'Repository has a README',
    applies: () => true,
    async run(app, ctx) {
        const files = await ctx.glob('*', app.path)
        if (files.some((file) => /^readme(\.[a-z]+)?$/i.test(file))) return []
        return [
            {
                kind: 'no-readme',
                subject: 'README',
                severity: 'low',
                title: 'No README at the repository root',
                detail: `${app.name} has no README file at its root, so nobody can tell what it is.`,
                evidence: { root: app.path },
                fix: 'none',
            },
        ]
    },
}
