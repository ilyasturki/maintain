import type { Detector } from '../../core/detector.ts'
import { releaseBranchDrift } from './branch-drift.ts'
import { releaseTagBehind } from './tag-behind.ts'
import { releaseUnpublished } from './unpublished.ts'
import { releaseVersionMismatch } from './version-mismatch.ts'

export const RELEASE_DETECTORS: Detector[] = [
    releaseVersionMismatch,
    releaseTagBehind,
    releaseUnpublished,
    releaseBranchDrift,
]
