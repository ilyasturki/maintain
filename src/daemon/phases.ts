import { fixPhase } from '../fix/index.ts'
import { reviewPhase } from '../review/phase.ts'
import { notifyPhase } from '../notify/phase.ts'
import { prodPhase } from './prod-phase.ts'
import { scanPhase } from './scan-phase.ts'
import type { Phase } from './types.ts'

export const PHASES: Phase[] = [
    scanPhase,
    prodPhase,
    fixPhase,
    reviewPhase,
    notifyPhase,
]
