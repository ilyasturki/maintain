import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { assets, checkAssets } from './assets.ts'
import type { Input } from './common.ts'
import { checkContent, content } from './content.ts'
import { deploy } from './deploy.ts'
import { checkDomain, domain } from './domain.ts'
import { checkDown, down } from './down.ts'
import { checkExposed, exposed } from './exposed.ts'
import { checkHeaders, headers } from './headers.ts'
import { checkTls, tls } from './tls.ts'
import { checkVersion, version } from './version.ts'

export const PROD_DETECTORS: Detector[] = [
    down,
    assets,
    content,
    tls,
    domain,
    version,
    headers,
    exposed,
    deploy,
]

export type NamedCheck = {
    id: string
    run(input: Input): Promise<RawFinding[]>
}

export const PROD_CHECKS: NamedCheck[] = [
    {
        id: 'prod/down',
        run: async (input) => (await checkDown(input, null)).findings,
    },
    { id: 'prod/content', run: checkContent },
    { id: 'prod/assets', run: checkAssets },
    { id: 'prod/tls', run: checkTls },
    { id: 'prod/domain', run: checkDomain },
    { id: 'prod/version', run: checkVersion },
    { id: 'prod/headers', run: checkHeaders },
    { id: 'prod/exposed', run: checkExposed },
]
