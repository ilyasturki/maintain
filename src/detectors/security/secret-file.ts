import type { Detector } from '../../core/detector.ts'
import { join } from 'node:path'
import {
    allowLine,
    basename,
    isAllowed,
    isFixture,
    securityConfig,
    trackedFiles,
} from './common.ts'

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

const TEST_ENV = /^\.env\.(?:test|testing|ci|e2e)(?:\..+)?$/
const FIXTURE_HEADER =
    /test fixtures?|no real secrets?|fake (?:values?|secrets?|credentials?)|dummy (?:values?|secrets?)|not real/i

function headerSaysFixture(text: string | null): boolean {
    if (text === null) return false
    const header = text
        .split('\n')
        .slice(0, 8)
        .filter((line) => /^\s*#/.test(line))
        .join('\n')
    return FIXTURE_HEADER.test(header)
}

const PUBLIC_PEM = /BEGIN (?:PUBLIC KEY|CERTIFICATE|RSA PUBLIC KEY)/
const PRIVATE_PEM = /PRIVATE KEY/

export const secretFile: Detector = {
    id: 'security/secret-file',
    watcher: 'security',
    title: 'No secret files are tracked',
    applies: () => true,
    async run(app, ctx) {
        const config = await securityConfig(ctx, app)
        const findings = []
        for (const path of await trackedFiles(ctx, app)) {
            const kind = sensitiveKind(path)
            if (!kind || isAllowed(path, config.allow)) continue
            if (kind === 'private key') {
                const text = await ctx.readFile(join(app.path, path))
                if (
                    text !== null
                    && PUBLIC_PEM.test(text)
                    && !PRIVATE_PEM.test(text)
                )
                    continue
            }
            const fixture =
                isFixture(path, config)
                || (kind === 'environment file'
                    && TEST_ENV.test(basename(path))
                    && headerSaysFixture(
                        await ctx.readFile(join(app.path, path)),
                    ))
            findings.push({
                kind: 'secret-file',
                subject: path,
                severity: fixture ? ('info' as const) : ('high' as const),
                title:
                    fixture ?
                        `${path} looks like a test fixture`
                    :   `${path} is tracked by git`,
                detail:
                    fixture ?
                        `${path} looks like a ${kind} but sits where test fixtures live, so it is probably not a real secret.`
                    :   `${path} looks like a ${kind} and should not be committed. Untrack it, add it to .gitignore and rotate what it holds.`,
                evidence: {
                    file: path,
                    reason: kind,
                    fixture,
                    allowLine: allowLine(path),
                },
                fix: 'manual' as const,
            })
        }
        return findings
    },
}
