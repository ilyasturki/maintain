import { $ } from 'bun'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const out = process.env.MAINTAIN_OUT ?? resolve(root, 'dist/maintain')

await $`bun run build:ui`.cwd(root)
await $`bun build --compile src/cli.ts --asset ui/dist --outfile ${out}`.cwd(
    root,
)
