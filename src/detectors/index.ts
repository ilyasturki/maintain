import type { Detector } from '../core/detector.ts'
import { noReadme } from './hygiene/no-readme.ts'

export const DETECTORS: Detector[] = [noReadme]
