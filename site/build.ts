import { cp, mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { BRAND } from '../src/core/brand.ts'
import { HOSTED, SOURCE } from './settings.ts'

export async function buildSite({
    out = join(import.meta.dirname, 'dist'),
    name = BRAND,
    hosted = HOSTED,
    source = SOURCE,
    address = process.env.SITE_ADDRESS ?? '',
} = {}): Promise<string> {
    const linked = (text: string, anchor: string) =>
        source ? `<a href="${source}${anchor}">${text}</a>` : text
    const instructions = 'the instructions that come with the code'
    const said: Record<string, string> = {
        NAME: name,
        // Link previews only follow a whole address to their picture.
        ADDRESS: address && `${address.replace(/\/+$/, '')}/`,
        ACTION: hosted ?? 'run.html',
        FIELD: hosted ? 'name="app" data-check' : '',
        BUTTON: hosted ? 'Look after it' : 'How to run it',
        NOTE: hosted ? '' : 'For now it runs on your own computer.',
        SIGNIN: hosted ? `<a class="plain" href="${hosted}">Sign in</a>` : '',
        GET:
            source ?
                `Get the code.\n<pre><code>git clone ${source.replace(/\/(?=[^/]+$)/, '/<wbr />')}\ncd ${basename(source, '.git')}</code></pre>`
            :   'Get a copy of the code, and open its folder in the terminal.',
        UBUNTU: linked(instructions, '#on-ubuntu'),
        DOCS: linked(instructions, '#start'),
    }
    await rm(out, { recursive: true, force: true })
    await mkdir(out, { recursive: true })
    const copied = ['look.css', 'page.js', 'fonts', 'img'].map((file) =>
        cp(join(import.meta.dirname, file), join(out, file), {
            recursive: true,
        }),
    )
    const pages = ['index.html', 'run.html'].map(async (page) => {
        const written = await Bun.file(join(import.meta.dirname, page)).text()
        await Bun.write(
            join(out, page),
            written.replace(/%([A-Z]+)%/g, (_, key: string) => said[key]!),
        )
    })
    await Promise.all([...copied, ...pages])
    return out
}

if (import.meta.main) {
    console.log(`The page is in ${await buildSite()}`)
    if (!SOURCE)
        console.log(
            'Before it goes online, set the address of the code: SOURCE in site/settings.ts.',
        )
}
