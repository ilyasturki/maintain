import type { Detector } from '../../core/detector.ts'
import { basename, isAllowed, securityConfig, trackedFiles } from './common.ts'

const ENV_TEMPLATE = /^\.env\.(example|sample|template)$/
const SENSITIVE: [RegExp, string][] = [
    [/^\.env(\..+)?$/, 'environment file'],
    [/^(.+\.pem|.+\.key|id_rsa|id_ed25519)$/, 'private key'],
    [/^.+\.(p12|keystore)$/, 'key store'],
    [/^(credentials\.json|service-account.*\.json)$/, 'credentials file'],
]

export function sensitiveKind(path: string): string | null {
    const name = basename(path)
    if (ENV_TEMPLATE.test(name)) return null
    return SENSITIVE.find(([pattern]) => pattern.test(name))?.[1] ?? null
}

export const secretFile: Detector = {
    id: 'security/secret-file',
    watcher: 'security',
    title: 'No secret files are tracked',
    applies: () => true,
    async run(app, ctx) {
        const { allow } = await securityConfig(ctx, app)
        const findings = []
        for (const path of await trackedFiles(ctx, app)) {
            const kind = sensitiveKind(path)
            if (!kind || isAllowed(path, allow)) continue
            findings.push({
                kind: 'secret-file',
                subject: path,
                severity: 'high' as const,
                title: `${path} is tracked by git`,
                detail: `${path} looks like a ${kind} and should not be committed. Untrack it, add it to .gitignore and rotate what it holds.`,
                evidence: { file: path, reason: kind },
                fix: 'manual' as const,
            })
        }
        return findings
    },
}
