import { BRAND } from '../core/brand.ts'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from '../core/disk.ts'

export const UNIT_NAME = 'maintain.service'

export type UnitOptions = {
    execStart: string
    path: string
    env?: Record<string, string>
}

const quote = (pair: string): string =>
    `"${pair.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`

export function unitText(options: UnitOptions): string {
    const extra = Object.entries(options.env ?? {})
        .map(([key, value]) => `Environment=${quote(`${key}=${value}`)}\n`)
        .join('')
    return `[Unit]
Description=${BRAND}: keeps your apps maintained
After=network-online.target

[Service]
Type=simple
ExecStart=${options.execStart}
Environment=${quote(`PATH=${options.path}`)}
${extra}Restart=on-failure
RestartSec=30
Nice=10
IOSchedulingClass=idle
CPUWeight=20
MemoryMax=2G
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
WantedBy=default.target
`
}

export function installUnit(options: UnitOptions & { dir: string }): {
    file: string
    commands: string[]
} {
    mkdirSync(options.dir, { recursive: true })
    const file = join(options.dir, UNIT_NAME)
    writeFileSync(file, unitText(options))
    return {
        file,
        commands: [
            'systemctl --user daemon-reload',
            `systemctl --user enable --now ${UNIT_NAME}`,
        ],
    }
}
