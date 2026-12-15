import type { Detector } from '../core/detector.ts'
import { noReadme } from './hygiene/no-readme.ts'
import { historySecret, secret } from './security/gitleaks.ts'
import { secretFile } from './security/secret-file.ts'
import { vuln } from './security/vuln.ts'
import { workflowRisk } from './security/workflow-risk.ts'

export const DETECTORS: Detector[] = [
    noReadme,
    vuln,
    secret,
    secretFile,
    historySecret,
    workflowRisk,
]
