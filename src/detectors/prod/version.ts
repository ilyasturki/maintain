import type { Detector } from '../../core/detector.ts'
import { DAY_MS } from '../../core/settings.ts'
import {
    type Input,
    finding,
    inputFor,
    isWatched,
    label,
    span,
} from './common.ts'
import { repoSide, sameVersion } from './repo-version.ts'
import { snapshotOf } from './snapshot.ts'
import { VERIFY_GAP_MS, VERIFY_ROUNDS, readState, writeState } from './state.ts'

export async function checkVersion(input: Input) {
    const { config, ctx, app } = input
    if (!config.version) return []
    const snap = await snapshotOf(ctx, app, config)
    const deployed = snap.version?.value
    if (!deployed) return []
    const repo = await repoSide(ctx, app, config.version.compare, deployed)
    if (!repo || repo.green !== true) return []
    if (sameVersion(config.version.compare, deployed, repo.value)) return []
    const lagMs =
        repo.sinceIso ? ctx.now().getTime() - Date.parse(repo.sinceIso) : 0
    if (lagMs < config.versionLagHours * 3_600_000) return []
    const shownDeployed =
        config.version.compare === 'sha' ? deployed.slice(0, 7) : deployed
    const name = label(config.urls[0] as string)
    return [
        finding(
            'behind',
            name,
            'medium',
            `Production runs ${shownDeployed}, main has had ${repo.shownAs} for ${span(lagMs / 3_600_000)}`,
            `${name} reports ${shownDeployed}. The default branch is on ${repo.shownAs} since ${repo.sinceIso}, and its checks pass.`,
            {
                deployed,
                main: repo.value,
                since: repo.sinceIso,
                lagDays: Math.floor(lagMs / DAY_MS),
                compare: config.version.compare,
            },
        ),
    ]
}

export const version: Detector = {
    id: 'prod/version',
    watcher: 'prod',
    title: 'Production runs what the default branch has',
    applies: () => true,
    active: isWatched,
    async run(app, ctx) {
        const input = await inputFor(app, ctx)
        if (!input?.config.version) return []
        const snap = await snapshotOf(ctx, app, input.config)
        const state = await readState(ctx, app.id)
        const seen = snap.version?.value ?? null
        if (seen !== null && seen !== state.version) {
            if (state.version !== null) {
                state.pending.push({
                    action: 'deploy_detected',
                    detail: { from: state.version, to: seen },
                })
                state.verify = {
                    from: state.version,
                    to: seen,
                    left: VERIFY_ROUNDS,
                    nextAt: new Date(
                        ctx.now().getTime() + VERIFY_GAP_MS,
                    ).toISOString(),
                }
            }
            state.version = seen
            const fresh = await readState(ctx, app.id)
            fresh.pending = state.pending
            fresh.verify = state.verify
            fresh.version = state.version
            await writeState(ctx, app.id, fresh)
        }
        return checkVersion(input)
    },
}
