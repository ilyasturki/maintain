import { availableParallelism } from 'node:os'
import { defineConfig, devices } from '@playwright/test'
import { E2E_TOKEN } from './e2e/support.ts'

const desktop = { width: 1280, height: 800 }
const phone = { width: 390, height: 844 }

export default defineConfig({
    testDir: 'e2e',
    testMatch: '**/*.spec.ts',
    outputDir: 'test-results',
    fullyParallel: true,
    forbidOnly: true,
    timeout: 60_000,
    expect: { timeout: 20_000 },
    workers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2))),
    reporter: [
        ['list'],
        ['html', { outputFolder: 'playwright-report', open: 'never' }],
    ],
    use: {
        trace: 'on-first-retry',
        extraHTTPHeaders: { authorization: `Bearer ${E2E_TOKEN}` },
    },
    projects: [
        {
            name: 'desktop-light',
            use: {
                ...devices['Desktop Chrome'],
                viewport: desktop,
                colorScheme: 'light',
            },
        },
        {
            name: 'desktop-dark',
            use: {
                ...devices['Desktop Chrome'],
                viewport: desktop,
                colorScheme: 'dark',
            },
        },
        {
            name: 'phone-light',
            use: {
                ...devices['Pixel 7'],
                viewport: phone,
                colorScheme: 'light',
            },
        },
        {
            name: 'phone-dark',
            use: {
                ...devices['Pixel 7'],
                viewport: phone,
                colorScheme: 'dark',
            },
        },
    ],
})
