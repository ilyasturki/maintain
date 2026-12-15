import { notifyPhase } from '../notify/phase.ts'
import { scanPhase } from './scan-phase.ts'
import type { Phase } from './types.ts'

// fix: add `fixPhase` between scan and notify once src/fix exports processQueue.
export const PHASES: Phase[] = [scanPhase, notifyPhase]
