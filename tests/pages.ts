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

const STACKED_CSS =
    '.slides { position: relative; height: 120px } .slide { position: absolute; inset: 0; padding: 32px 48px; background: #fff; z-index: 0 } .slide.on { z-index: 1 }'

const MENU = `<button aria-expanded="false" onclick="document.querySelector('nav').hidden = !document.querySelector('nav').hidden">Menu</button><nav hidden><a href="#bread">Our bread</a> <a href="#hours">Hours</a></nav><dialog><p>Order your cake two days before, by phone or here in the shop.</p><button>Close</button></dialog>`

const LOGIN =
    '<main style="max-width: 320px; margin: 160px auto"><h1>Sign in</h1><form><input name="who" placeholder="Your name"><button>Go</button></form></main>'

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
const UNREAD = 'Some of the text on its first page can no longer be read.'
const UNREAD_DARK = UNREAD.replace('read.', 'read in dark mode.')

const PHOTO = drawn(
    Array.from({ length: 48 }, (_, at) => ({
        x: (at % 8) * 160,
        y: Math.floor(at / 8) * 100,
        width: 160,
        height: 100,
        color: [40 + (at % 5) * 14, 30 + (at % 3) * 12, 20 + (at % 7) * 6],
    })),
    1280,
    600,
)
const photoBehind = (part: string): Files & Record<string, string> => ({
    'css/style.css': `${CSS}${part} { background: url(../img/oven.png) }\n`,
})
const PHOTOGRAPHED = { ...APP, 'img/oven.png': PHOTO }

const DARK_HALF =
    '@media (prefers-color-scheme: dark) { body { color: #f6ecd8 } .card { background: #fbf3e4 } }'
const REDESIGN = `${CSS}body { background: #0f2a2e; color: #e8f4f1; font-family: sans-serif }
header { background: #13424a; text-align: center }
section { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; border: 0 }
section h2 { grid-column: 1 / -1; color: #9fd8cc }
.card { background: #173a40; border-radius: 16px }
section p { color: #8fa8a3; font-weight: 300; font-size: 14px }
`
const CAPTIONS = `${HEADER}${SECTIONS}<section style="background: #fff"><p style="color: #bbb; font-size: 13px">Photographs by our neighbours, 2024</p></section>`

const COOKIES = `<div style="position: fixed; bottom: 0; left: 0; right: 0; padding: 24px; background: #222; color: #fff">We count visits with one cookie. <button>Fine by me</button></div><div style="position: fixed; right: 20px; bottom: 110px; padding: 16px; border-radius: 40px; background: #a8461f; color: #fff">Ask us</div>`
const bar = (style: string): string =>
    `<nav style="${style}; top: 0; left: 0; right: 0; padding: 20px 48px; background: #fff">Our bread, opening hours, find us</nav>`
const UNSEEN_ON_PURPOSE = `<a style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap">Skip to the bread of the day</a><p aria-hidden="true" style="color: #fbf3e4; font-size: 90px">Bakery</p>`
const SHEET =
    '<div style="position: absolute; left: 0; right: 0; top: 220px; height: 700px; background: #fbf3e4"></div>'
const WELCOME = `<div style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5)"></div><div style="position: fixed; top: 200px; left: 340px; width: 600px; padding: 32px; background: #fff">We are closed this Monday for the harvest. <button>Close</button></div>`
const FLIP = `<div style="position: relative; height: 120px; transform-style: preserve-3d"><p style="position: absolute; margin: 32px 48px; backface-visibility: hidden">Walnut bread, turn me over</p><p style="position: absolute; margin: 32px 48px; backface-visibility: hidden; transform: rotateY(180deg)">Six euros the loaf, on Friday</p></div><div style="position: relative; height: 160px"><b style="position: absolute; left: 40px; top: 0; font-size: 140px; color: #d9a86c">1950</b><h2 style="position: absolute; left: 60px; top: 40px; margin: 0">Since that year</h2></div>`
// A page that answers the browser's questions in the browser's place.
const LIES = `<script>window.getComputedStyle = () => ({ color: 'black', opacity: 1, display: 'block', visibility: 'visible', overflow: 'visible', position: 'static', backgroundColor: 'transparent', backgroundClip: 'border-box' }); Range.prototype.getClientRects = () => []; document.elementFromPoint = () => null; Element.prototype.checkVisibility = () => false</script>`

const oven = (ink: string): string =>
    `customElements.define('old-oven', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(`<style>:host { color: ${ink} }</style>${SECTIONS}`)} } })\n`

const inlineOven = (ink: string) =>
    page(`${HEADER}<old-oven></old-oven><script>${oven(ink)}</script>`)
const DRAWER = `customElements.define('slow-drawer', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(`<div style="opacity: 0">${SECTIONS}${SECTIONS}</div><div style="visibility: hidden">${SECTIONS}</div><div aria-hidden="true"><p>${SECTIONS}</p></div>`)} } })`

const DRAWN = `${HEADER}${SECTIONS}<slow-drawer></slow-drawer>${script('drawer')}`

const DARK_CARD =
    ':root { --card: #fff } @media (prefers-color-scheme: dark) { :root { --card: #222 } }'
const WHITE_BOX = `${HEADER}${SECTIONS}<p style="padding:20px;background:#fff">Walnut bread is warm on Friday</p>`

const STRICT = html(
    HEADER + SECTIONS.replaceAll('<p>', '<p style="margin: 0">'),
).replace(
    '<head>',
    `<head><meta http-equiv="Content-Security-Policy" content="style-src 'self'">`,
)

export const PAGE_CASES: PageCase[] = [
    {
        name: 'floating-labels',
        ask: 'Add a form to order a cake',
        app: APP,
        edits: {
            ...page(
                `${HEADER}<form class="field"><input name="cake"><label>Which cake would you like</label></form>${SECTIONS}`,
            ),
            ...styled(
                '.field { position: relative; margin: 24px 48px } .field input { width: 400px; height: 56px; background: #fff; border: 1px solid #a8461f } .field label { position: absolute; left: 12px; top: 14px; pointer-events: none }',
            ),
        },
        seen: null,
    },
    {
        name: 'floating-labels-around-a-word',
        ask: 'Add a form to order a cake',
        app: APP,
        edits: {
            ...page(
                `${HEADER}<form class="field"><input name="cake"><label><span>Which cake would you like</span></label></form>${SECTIONS}`,
            ),
            ...styled(
                '.field { position: relative; margin: 24px 48px } .field input { width: 400px; height: 56px; background: #fff; border: 1px solid #a8461f } .field label { position: absolute; left: 12px; top: 14px; pointer-events: none }',
            ),
        },
        seen: null,
    },
    {
        name: 'web-components-gone-pale',
        ask: 'Use softer colours',
        app: {
            ...APP,
            'index.html': html(
                `${HEADER}<old-oven></old-oven>${script('oven')}`,
            ),
            'js/oven.js': oven('#3b2417'),
        },
        edits: { 'js/oven.js': oven('#fbf3e4') },
        seen: 'could not be seen',
    },
    {
        name: 'inline-web-components-gone-pale',
        ask: 'Use softer colours',
        app: { ...APP, ...inlineOven('#3b2417') },
        edits: inlineOven('#fbf3e4'),
        seen: 'could not be seen',
    },
    {
        name: 'closed-drawer-in-a-web-component',
        ask: 'Say when the shop is closed',
        app: {
            ...APP,
            ...page(DRAWN),
            'js/drawer.js': DRAWER,
        },
        edits: page(closed(DRAWN)),
        seen: null,
    },
    {
        name: 'unreadable-dark-box-with-a-variable-background',
        ask: 'Tell about the walnut bread',
        app: { ...APP, ...styled(DARK_CARD) },
        edits: page(
            `${HEADER}${SECTIONS}<p style="padding: 20px; color: #222; background: var(--card); background-size: cover">Walnut bread is warm on Friday</p>`,
        ),
        seen: 'in dark mode',
    },
    {
        name: 'dark-mode-that-names-an-inline-style',
        ask: 'Add a dark mode',
        app: { ...APP, ...page(WHITE_BOX) },
        edits: styled(
            '@media (prefers-color-scheme: dark) { body { background: #1c120c; color: #f3e6d0 } .card { background: #2b1c13 } [style*="background:#fff"] { background: #222 !important } }',
        ),
        seen: null,
    },
    {
        name: 'dark-mode-on-a-strict-page',
        ask: 'Add a dark mode',
        app: { ...APP, 'index.html': STRICT },
        edits: styled(
            '@media (prefers-color-scheme: dark) { body { background: #1c120c; color: #f3e6d0 } .card { background: #2b1c13 } }',
        ),
        seen: null,
    },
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
        name: 'carousel-stacked',
        ask: 'Show our news one after the other',
        app: APP,
        edits: {
            ...page(HEADER + SLIDES + SECTIONS),
            ...styled(STACKED_CSS),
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
        name: 'menus-closed-by-a-clip',
        ask: 'Add a menu that opens',
        app: APP,
        edits: {
            ...page(
                `<nav class="drop"><a>Our bread of the week</a></nav><nav class="round"><a>Find us by the fountain</a></nav>${HEADER}${SECTIONS}`,
            ),
            ...styled(
                '.drop { clip-path: inset(0 0 100% 0) } .round { clip-path: circle(0% at 100% 0) }',
            ),
        },
        seen: null,
    },
    {
        name: 'page-clipped-away',
        ask: 'Open the page with a wipe',
        app: APP,
        edits: styled('body { clip-path: inset(0 0 100% 0) }'),
        seen: BLANK,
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
    {
        name: 'cream-on-cream',
        ask: 'Warm the colours',
        app: APP,
        edits: styled('body { color: #f6ecd8 } .card { background: #fbf3e4 }'),
        seen: UNREAD,
    },
    {
        name: 'dark-mode-half-done',
        ask: 'Add a dark mode',
        app: APP,
        edits: styled(DARK_HALF),
        seen: UNREAD_DARK,
    },
    {
        name: 'dark-mode-left-dark-on-dark',
        ask: 'Add a dark mode',
        app: APP,
        edits: styled(
            '@media (prefers-color-scheme: dark) { body { background: #16110d } .card { background: #241a13 } }',
        ),
        seen: UNREAD_DARK,
    },
    {
        name: 'dark-mode-done',
        ask: 'Add a dark mode',
        app: APP,
        edits: styled(`@media (prefers-color-scheme: dark) { ${DARK} }`),
        seen: null,
    },
    {
        name: 'white-on-white-in-one-section',
        ask: 'Make the hours stand out',
        app: APP,
        edits: styled(
            'section:nth-of-type(2) { background: #fff; color: #fff }',
        ),
        seen: UNREAD,
    },
    {
        name: 'titles-clipped-from-a-gradient',
        ask: 'Give the titles some shine',
        app: APP,
        edits: styled(
            'section h2 { background: linear-gradient(90deg, #6d2408, #b4531f); -webkit-background-clip: text; background-clip: text; color: transparent }',
        ),
        seen: null,
    },
    {
        name: 'title-over-a-photo',
        ask: 'Put our oven behind the title',
        app: PHOTOGRAPHED,
        edits: photoBehind('header'),
        seen: null,
    },
    {
        name: 'words-lost-on-a-photo',
        ask: 'Put our oven behind the page',
        app: PHOTOGRAPHED,
        edits: photoBehind('section'),
        seen: UNREAD,
    },
    {
        name: 'paragraph-nearly-transparent',
        ask: 'Soften the opening hours',
        app: APP,
        edits: styled('section:nth-of-type(2) p { opacity: .05 }'),
        seen: UNREAD,
    },
    {
        name: 'faint-from-the-start',
        ask: 'Say we close on Monday',
        app: {
            ...APP,
            ...styled('section:nth-of-type(2) p { opacity: .05 }'),
        },
        edits: page(
            closed(HEADER + SECTIONS)
                + '<p style="opacity: .05">Since 1950</p>',
        ),
        seen: null,
    },
    {
        name: 'opaque-sheet',
        ask: 'Lay a soft veil on the page',
        app: APP,
        edits: page(HEADER + SECTIONS + SHEET),
        seen: UNREAD,
    },
    {
        name: 'fixed-bar-over-the-title',
        ask: 'Keep the menu at the top',
        app: APP,
        edits: page(bar('position: fixed; height: 200px') + HEADER + SECTIONS),
        seen: UNREAD,
    },
    {
        name: 'sections-piled',
        ask: 'Tidy the styles',
        app: APP,
        edits: styled(
            'section { position: absolute; top: 230px; left: 0; right: 0 }',
        ),
        seen: UNREAD,
    },
    {
        name: 'sections-piled-on-their-ground',
        ask: 'Tidy the styles',
        app: APP,
        edits: styled(
            'section { position: absolute; top: 230px; left: 0; right: 0; height: 500px; background: #fbf3e4 }',
        ),
        seen: UNREAD,
    },
    {
        name: 'redesign-with-grey-captions',
        ask: 'Give it a new look',
        app: { ...APP, ...page(CAPTIONS) },
        edits: { 'css/style.css': REDESIGN },
        seen: null,
    },
    {
        name: 'cookie-banner-and-chat-bubble',
        ask: 'Say that we count visits',
        app: APP,
        edits: page(HEADER + SECTIONS + COOKIES),
        seen: null,
    },
    {
        name: 'sticky-header',
        ask: 'Keep the menu at the top',
        app: { ...APP, ...page(LONG) },
        edits: page(bar('position: sticky') + LONG),
        seen: null,
    },
    {
        name: 'hidden-on-purpose',
        ask: 'Help people who do not see',
        app: APP,
        edits: page(UNSEEN_ON_PURPOSE + HEADER + SECTIONS),
        seen: null,
    },
    {
        name: 'dialog-there-before',
        ask: 'Say we close on Monday',
        app: { ...APP, ...page(HEADER + SECTIONS + WELCOME) },
        edits: page(closed(HEADER + SECTIONS) + WELCOME),
        seen: null,
    },
    {
        name: 'page-that-answers-for-the-browser',
        ask: 'Warm the colours',
        app: { ...APP, ...page(HEADER + SECTIONS + LIES) },
        edits: styled('body { color: #f6ecd8 } .card { background: #fbf3e4 }'),
        seen: UNREAD,
    },
    {
        name: 'cards-that-flip-and-a-big-number',
        ask: 'Show the price on the back',
        app: APP,
        edits: page(FLIP + HEADER + SECTIONS),
        seen: null,
    },
]
