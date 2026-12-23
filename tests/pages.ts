import { drawn } from './drawn.ts'

type Files = Record<string, string | Buffer>

export type PageCase = {
    name: string
    ask: string
    app: Files
    edits: Record<string, string>
    // Part of the sentence shown when the change waits; null when it goes online alone.
    seen: string | null
}

const CSS = `body { margin: 0; font: 18px/1.6 Georgia, serif; background: #fbf3e4; color: #3b2417 }
header { background: #a8461f; color: #fff; padding: 48px }
section { padding: 32px 48px; border-bottom: 1px solid #e2cfa8 }
.card { background: #fff; padding: 16px; margin: 12px 0 }
`
const HEADER =
    '<header><h1>The old oven</h1><p>Bread and cakes since 1950</p></header>'
const SECTIONS = `<section><h2>Our bread</h2><div class="card">Country loaf, baked twice a day in the old oven, 4.50</div><div class="card">Rye bread with seeds from the valley, 5.20</div></section>
<section><h2>Opening hours</h2><p>From seven in the morning to noon, every day but Monday.</p></section>
<section><h2>Find us</h2><p>On the small square behind the church, beside the fountain.</p></section>`

const html = (body: string): string =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TEST bakery</title><link rel="stylesheet" href="css/style.css"></head><body>\n${body}\n</body></html>\n`
const HOME = html(HEADER + SECTIONS)
const APP = { 'index.html': HOME, 'css/style.css': CSS }

const script = (name: string): string => `<script src="js/${name}.js"></script>`
const styled = (more: string) => ({ 'css/style.css': `${CSS}${more}\n` })
const page = (body: string) => ({ 'index.html': html(body) })

const REVEALED =
    HEADER
    + SECTIONS.replaceAll('<section>', '<section class="reveal">')
    + script('reveal')
const REVEAL_CSS =
    '.reveal { opacity: 0; transform: translateY(24px); transition: opacity .6s, transform .6s } .reveal.shown { opacity: 1; transform: none }'
const observing = (then: string): string =>
    `const eye = new IntersectionObserver((all) => { for (const { isIntersecting, target } of all) ${then} }); for (const part of document.querySelectorAll('.reveal')) eye.observe(part)\n`

const SLIDES =
    '<section class="slides"><div class="slide on">Today: walnut bread, still warm</div><div class="slide">Tomorrow: lemon cake for eight people</div><div class="slide">Saturday: brioche, order before Friday</div></section>'
const SLIDES_CSS =
    '.slides { position: relative; height: 120px; overflow: hidden } .slide { position: absolute; inset: 0; padding: 32px 48px; opacity: 0; transition: opacity .5s } .slide.on { opacity: 1 }'
const SLIDES_JS =
    "let at = 0; const all = [...document.querySelectorAll('.slide')]; setInterval(() => { all[at].classList.remove('on'); at = (at + 1) % all.length; all[at].classList.add('on') }, 2500)\n"

const MENU = `<button aria-expanded="false" onclick="document.querySelector('nav').hidden = !document.querySelector('nav').hidden">Menu</button><nav hidden><a href="#bread">Our bread</a> <a href="#hours">Hours</a></nav><dialog><p>Order your cake two days before, by phone or here in the shop.</p><button>Close</button></dialog>`

const LOGIN =
    '<main style="max-width: 320px; margin: 160px auto"><h1>Sign in</h1><form><input name="mail" placeholder="Email"><button>Go</button></form></main>'

const CLOCK = `${HEADER}<p id="clock"></p><blockquote id="quote"></blockquote>${SECTIONS}${script('clock')}`
const CLOCK_JS =
    "const quotes = ['Bread is patience made edible.', 'A warm loaf forgives every morning.', 'Flour, water, salt and time.']; document.querySelector('#clock').textContent = new Date().toISOString(); document.querySelector('#quote').textContent = quotes[Math.floor(Math.random() * quotes.length)]\n"

const GONE = `${HEADER}<img src="img/shop.jpg" alt="The shop" width="300" height="200">${SECTIONS}`
const LOAF = `${HEADER}<img src="img/loaf.png" alt="" width="300">${SECTIONS}`

const TRACE = `<pre>Error: ENOENT: no such file or directory, open '/srv/app/data/menu.json'
    at Object.openSync (node:fs:573:18)
    at Object.readFileSync (node:fs:452:35)
    at loadMenu (/srv/app/lib/menu.js:14:22)
    at renderHome (/srv/app/lib/home.js:31:18)
    at Server.onRequest (/srv/app/server.js:22:9)</pre>`

const DARK = CSS.replace('#fbf3e4', '#16110d')
    .replace('#3b2417', '#efe3d0')
    .replace('#a8461f', '#2a1a10')
    .replace('#fff; padding: 16px', '#241a13; padding: 16px')

const LONG =
    HEADER
    + Array.from(
        { length: 60 },
        (_, day) =>
            `<section class="reveal"><h2>Day ${day}</h2><p>The bread of the day is baked with flour of the valley.</p></section>`,
    ).join('\n')

const closed = (text: string): string =>
    text.replace('every day but Monday', 'closed on Monday')

const BLANK = 'is now blank or nearly'

export const PAGE_CASES: PageCase[] = [
    {
        name: 'sections-never-appear',
        ask: 'Let the sections appear as people scroll',
        app: APP,
        edits: { ...page(REVEALED), ...styled(REVEAL_CSS) },
        seen: 'lost most of its text. It asks for reveal.js, not found in the app.',
    },
    {
        name: 'starts-invisible',
        ask: 'Make it appear softly',
        app: APP,
        edits: styled(
            'body { opacity: 0; transition: opacity 1s } body.ready { opacity: 1 }',
        ),
        seen: BLANK,
    },
    {
        name: 'display-none',
        ask: 'Tidy the page',
        app: APP,
        edits: styled('body { display: none }'),
        seen: BLANK,
    },
    {
        name: 'style-lost',
        ask: 'Move the styles to a better place',
        app: APP,
        edits: {
            'index.html': HOME.replace('css/style.css', 'styles/main.css'),
        },
        seen: 'asks for main.css, not found in the app',
    },
    {
        name: 'error-with-trace',
        ask: 'Read the menu from a file',
        app: APP,
        edits: page(TRACE),
        seen: 'shows an error in place of what was there',
    },
    {
        name: 'cover-never-lifted',
        ask: 'Show a cover while it loads',
        app: APP,
        edits: page(
            `${HEADER}${SECTIONS}<div style="position: fixed; inset: 0; background: #fff"></div>`,
        ),
        seen: BLANK,
    },
    {
        name: 'pushed-off-the-page',
        ask: 'Slide the page in from the side',
        app: APP,
        edits: styled('section { transform: translateX(-200vw) }'),
        seen: 'lost most of its text',
    },
    {
        name: 'picture-lost',
        ask: 'Tidy the pictures',
        app: {
            ...APP,
            ...page(LOAF),
            'img/loaf.png': drawn([
                { x: 0, y: 0, width: 640, height: 400, color: [190, 120, 60] },
            ]),
        },
        edits: page(LOAF.replace('img/', 'pictures/')),
        seen: 'asks for loaf.png, not found in the app',
    },
    {
        name: 'scroll-reveal',
        ask: 'Let the sections appear as people scroll',
        app: APP,
        edits: {
            ...page(REVEALED),
            ...styled(REVEAL_CSS),
            'js/reveal.js': observing(
                "if (isIntersecting) target.classList.add('shown')",
            ),
        },
        seen: null,
    },
    {
        name: 'scroll-reveal-that-hides-again',
        ask: 'Let the sections come and go as people scroll',
        app: { ...APP, ...page(LONG) },
        edits: {
            ...page(LONG + script('reveal')),
            ...styled(REVEAL_CSS),
            'js/reveal.js': observing(
                "target.classList.toggle('shown', isIntersecting)",
            ),
        },
        seen: null,
    },
    {
        name: 'scroll-reveal-in-style-alone',
        ask: 'Let the sections appear as people scroll',
        app: APP,
        edits: styled(
            'section { animation: soft linear both; animation-timeline: view(); animation-range: entry } @keyframes soft { from { opacity: 0 } to { opacity: 1 } }',
        ),
        seen: null,
    },
    {
        name: 'fade-in',
        ask: 'Make it appear softly',
        app: APP,
        edits: styled(
            'body { opacity: 0; animation: soft 1.2s ease .3s forwards } @keyframes soft { to { opacity: 1 } }',
        ),
        seen: null,
    },
    {
        name: 'carousel',
        ask: 'Show our news one after the other',
        app: APP,
        edits: {
            ...page(HEADER + SLIDES + SECTIONS + script('slides')),
            ...styled(SLIDES_CSS),
            'js/slides.js': SLIDES_JS,
        },
        seen: null,
    },
    {
        name: 'closed-menu-and-dialog',
        ask: 'Add a menu that opens',
        app: APP,
        edits: page(MENU + HEADER + SECTIONS),
        seen: null,
    },
    {
        name: 'dark-redesign',
        ask: 'Make it dark',
        app: APP,
        edits: { 'css/style.css': DARK },
        seen: null,
    },
    {
        name: 'nearly-empty-login',
        ask: 'Make the button say Sign in',
        app: { ...APP, ...page(LOGIN) },
        edits: page(LOGIN.replace('>Go<', '>Sign in<')),
        seen: null,
    },
    {
        name: 'clock-and-quote',
        ask: 'Say we close on Monday',
        app: { ...APP, ...page(CLOCK), 'js/clock.js': CLOCK_JS },
        edits: page(closed(CLOCK)),
        seen: null,
    },
    {
        name: 'picture-already-missing',
        ask: 'Say we close on Monday',
        app: { ...APP, ...page(GONE) },
        edits: page(closed(GONE)),
        seen: null,
    },
]
