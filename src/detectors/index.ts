import type { Detector } from '../core/detector.ts'
import { ciDeprecatedRuntime } from './ci/deprecated.ts'
import { ciFlaky } from './ci/flaky.ts'
import { ciMissing, ciNotRunning } from './ci/missing.ts'
import { ciBotPr, ciStalePr } from './ci/pulls.ts'
import { ciRed } from './ci/red.ts'
import { ciSilent } from './ci/silent.ts'
import { ciUpdateBranchRed } from './ci/update-branch.ts'
import { flakeInputStale } from './deps/flake-input-stale.ts'
import { nixHashStale } from './deps/nix-hash-stale.ts'
import { lockfileDrift, lockfileMissing } from './deps/lockfile.ts'
import { outdated } from './deps/outdated.ts'
import { runtimeEol } from './deps/runtime-eol.ts'
import { dirty } from './hygiene/dirty.ts'
import { largeFile } from './hygiene/large-file.ts'
import { PROD_DETECTORS } from './prod/index.ts'
import { RELEASE_DETECTORS } from './release/index.ts'
import { noGitignore } from './hygiene/no-gitignore.ts'
import { noLicense } from './hygiene/no-license.ts'
import { noReadme } from './hygiene/no-readme.ts'
import { noRemote } from './hygiene/no-remote.ts'
import { stale } from './hygiene/stale.ts'
import { unpushed } from './hygiene/unpushed.ts'
import { historySecret, secret } from './security/gitleaks.ts'
import { secretFile } from './security/secret-file.ts'
import { vuln } from './security/vuln.ts'
import { workflowRisk } from './security/workflow-risk.ts'

export const DETECTORS: Detector[] = [
    noReadme,
    noRemote,
    unpushed,
    dirty,
    noLicense,
    noGitignore,
    largeFile,
    stale,
    vuln,
    secret,
    secretFile,
    historySecret,
    workflowRisk,
    flakeInputStale,
    nixHashStale,
    outdated,
    lockfileMissing,
    lockfileDrift,
    runtimeEol,
    ciRed,
    ciFlaky,
    ciMissing,
    ciNotRunning,
    ciStalePr,
    ciSilent,
    ciBotPr,
    ciUpdateBranchRed,
    ciDeprecatedRuntime,
    ...PROD_DETECTORS,
    ...RELEASE_DETECTORS,
]
