// Invented pages, each before and after one change, and the text the piece must hold.
const card = (title: string, text: string): string =>
    `<div class="card"><h3>${title}</h3><p>${text}</p></div>`

type Parts = {
    css?: string
    banner?: string
    intro?: string
    picture?: string
    button?: string
    fields?: string
    extra?: string
}

const DRAWING =
    "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='320' height='180'><rect width='320' height='180' fill='%23b5651d'/><circle cx='160' cy='90' r='60' fill='%23f4d7b0'/></svg>"

export const page = (parts: Parts = {}): string => `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;font:16px/1.5 sans-serif;background:#fff;color:#222}
header,section,footer{padding:24px max(20px,calc(50% - 320px))}
header{background:#f4ede4}h1,h3{margin:0 0 8px}
.card{border:1px solid #ddd;border-radius:8px;padding:12px 16px;margin:12px 0}
label{display:block;margin:12px 0}input{display:block;width:100%;box-sizing:border-box;padding:8px}
button{padding:12px 24px;border:0;border-radius:6px;background:#27566b;color:#fff;font:inherit}
img{display:block;max-width:100%;width:320px;height:180px}
footer{color:#777}
${parts.css ?? ''}
</style>
${parts.banner ?? ''}
<header><h1>Kiln Lane pottery</h1><p>${parts.intro ?? 'Evening classes for adults, small groups.'}</p></header>
<section>${parts.picture ?? `<img src="${DRAWING}" alt="A bowl">`}</section>
<section>${card('Wheel throwing', 'Tuesdays at 6pm, six places.')}${card('Hand building', 'Thursdays at 7pm, eight places.')}${card('Glazing', 'First Saturday of the month.')}</section>
<section id="book">
<label>Your name<input></label><label>Email<input></label>${parts.fields ?? ''}
${parts.button ?? '<button>Book a class</button>'}
</section>
${parts.extra ?? ''}
<footer>Kiln Lane, by the old bridge. Open weekdays.</footer>
`

const BROKEN =
    '<button style="background:#fff;color:#fff">Book a class</button>'

// A date, and a slide that shows something else on each load: `load` for each version, and again the next day.
const moving = (
    load: number,
): string => `<p id="now"></p><div id="slide" style="height:60px"></div><script>
const later = Date.now() - ${Date.now()} > 43200000
const show = () => {
    document.getElementById('now').textContent = 'Today is ' + new Date().toDateString()
    document.getElementById('slide').style.background = 'hsl(' + (${load} * 120 + (later ? 240 : 0)) % 360 + ' 70% 50%)'
}
show(); setInterval(show, 700)
</script>`

const DARK =
    'body,header{background:#14161a;color:#e8e8e8}.card{border-color:#333}'
const DIM =
    '<button style="background:#14161a;color:#1c1f24">Book a class</button>'

export type Case = {
    before: string
    after: string
    // Null when no piece must be shown.
    holds: string | null
    // Seen at a phone's width alone.
    phoneOnly?: boolean
}

const QUOTES = [
    'Fixed my brakes in an hour.',
    'Friendly and fair.',
    'They saved my old tandem, which nobody else would touch, and it rides better than the day I bought it.',
    'Great coffee while I waited.',
    'My chain has never been so quiet.',
    'Honest about what did not need doing.',
    'Back on the road the same day.',
]

const shop = (body: string, css = ''): string => `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Velo Bleu</title>
<style>
body{margin:0;font:17px/1.55 Georgia,serif;background:#f7f9fb;color:#17222b}
header,section,footer{padding:28px max(20px,calc(50% - 480px))}
header{background:#12446b;color:#fff;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
nav a{color:#cfe6ff;margin-right:14px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}@media(max-width:700px){.grid{grid-template-columns:1fr}}
.box{background:#fff;border:1px solid #d5dee6;border-radius:10px;padding:16px 20px;margin:12px 0}
label{display:block;margin:12px 0}input,textarea{display:block;width:100%;box-sizing:border-box;padding:9px;font:inherit}
.go{padding:13px 26px;border:0;border-radius:8px;background:#e4572e;color:#fff;font:bold 17px Georgia}
table{width:100%;border-collapse:collapse;background:#fff}td{padding:10px;border-bottom:1px solid #d5dee6}
footer{background:#0b2438;color:#9fb6c9}
${css}
</style>
<header><strong>Velo Bleu, bike repairs</strong><nav><a href="/">Home</a><a href="/prices">Prices</a></nav></header>
${body}
<footer>Velo Bleu. Repairs since 2011.</footer>
`

const CLOCK = `<section><p>It is now <b id="clock"></b> at the workshop.</p></section>
<script>const t=()=>document.getElementById('clock').textContent=new Date().toLocaleTimeString('en-GB');t();setInterval(t,1000)</script>`
// Another quote on each load, of another length: told by the version, the width and the day, not by chance, so the load that measures the rows shows what its picture did.
let made = 0
const live =
    (): string => `${CLOCK}<section><div class="box"><i id="quote"></i></div></section>
<script>const q=${JSON.stringify(QUOTES)},later=Date.now()-${Date.now()}>43200000
document.getElementById('quote').textContent=q[${made++ % 2}+2*(innerWidth<700)+later]</script>`

type Velo = {
    top?: string
    live?: string
    thursday?: string
    saturday?: string
    field?: string
    button?: string
    css?: string
}
const velo = (parts: Velo = {}): string =>
    shop(
        `${parts.top ?? ''}
<section><h1>Your bike, back on the road</h1><p>We repair city bikes, cargo bikes and e-bikes from our workshop behind the market. Drop it off in the morning, pick it up after work.</p></section>
${parts.live ?? live()}
<section class="grid"><div><h2>Services</h2>${['Tune-up', 'Wheels', 'E-bikes'].map((name) => `<div class="box"><h3>${name}</h3><p>Checked, repaired and tried on the road.</p></div>`).join('')}</div>
<div><h2>Opening hours</h2><div class="box">Monday to Friday, 8:00 to 18:30.</div>${parts.thursday ?? ''}<div class="box" id="saturday">${parts.saturday ?? 'Saturday, 9:00 to 13:00.'}</div><div class="box">Closed on Sunday.</div></div></section>
<section><h2>Questions</h2>${['Do I need to book?', 'How long does a tune-up take?', 'Do you lend bikes?', 'Do you collect bikes?', 'What if it costs more than planned?', 'Do you sell second-hand bikes?', 'Can I pay by card?', 'Do you repair pushchairs?'].map((asked) => `<div class="box"><h3>${asked}</h3><p>Ask us at the counter or call during opening hours; we will tell you honestly what we can do and when.</p></div>`).join('')}</section>
<section id="ask"><h2>Ask for a repair</h2><label>Your name<input></label><label>Phone number<input></label>${parts.field ?? ''}<label>What is wrong?<textarea rows="3"></textarea></label>${parts.button ?? '<button class="go">Send my request</button>'}</section>
<section><h2>Where we are</h2><p>12 Rue des Tanneurs, behind the covered market.</p></section>`,
        parts.css,
    )

const prices = (eighteenth: string): string =>
    shop(
        `<section><h1>Prices</h1><table>${Array.from({ length: 22 }, (_, i) => `<tr><td>Repair number ${i + 1}</td><td>${i === 17 ? eighteenth : `${12 + i} €`}</td></tr>`).join('')}</table><p>Parts are extra.</p></section>`,
    )

const UNSEEN =
    '<button class="go" style="background:#f7f9fb;color:#f7f9fb">Send my request</button>'
const GONE_ON_PHONES = '@media(max-width:700px){#ask .go{display:none}}'

export const CASES: Record<string, Case> = {
    'broken button': {
        before: page({ button: BROKEN }),
        after: page(),
        holds: 'button',
    },
    'missing picture': {
        before: page({
            picture: '<img src="gone.jpg" alt="A bowl">',
        }),
        after: page(),
        holds: 'img',
    },
    'new field': {
        before: page(),
        after: page({ fields: '<label>Phone<input></label>' }),
        holds: 'label:nth-of-type(3)',
    },
    colour: {
        before: page(),
        after: page({ css: 'button{background:#a8321a}' }),
        holds: 'button',
    },
    'text pushed down': {
        before: page(),
        after: page({
            banner: '<p style="margin:0;padding:12px 20px;background:#ffe9a8">Closed on Friday the 3rd.</p>',
        }),
        holds: 'body > p',
    },
    'dark page': {
        before: page({ css: DARK, button: DIM }),
        after: page({ css: DARK }),
        holds: 'button',
    },
    'animated page': {
        before: page({ extra: moving(1) }),
        after: page({ extra: moving(2), css: 'h3{color:#a8321a}' }),
        holds: 'h3',
    },
    'only what moves': {
        before: page({ extra: moving(1) }),
        after: page({ extra: moving(2) }),
        holds: null,
    },
    'nothing visible': {
        before: page(),
        after: `${page()}<!-- tidied -->`,
        holds: null,
    },
    'most of the page': {
        before: page(),
        after: page({ css: 'body,header{background:#123;color:#eee}' }),
        holds: null,
    },
    'low button, a clock and a quote above': {
        before: velo({ button: UNSEEN }),
        after: velo(),
        holds: '#ask .go',
    },
    'low button, a clock above': {
        before: velo({ live: CLOCK, button: UNSEEN }),
        after: velo({ live: CLOCK }),
        holds: '#ask .go',
    },
    'low button and a banner': {
        before: velo({ button: UNSEEN }),
        after: velo({
            top: '<p style="margin:0;padding:12px 20px;background:#ffe39a">Closed on Friday the 3rd.</p>',
        }),
        holds: '#ask .go',
    },
    'one price of a table': {
        before: prices('undefined €'),
        after: prices('29 €'),
        holds: 'tr:nth-child(18)',
    },
    'field among others': {
        before: velo(),
        after: velo({ field: '<label>Email address<input></label>' }),
        holds: '#ask label:nth-of-type(3)',
    },
    'one column': {
        before: velo(),
        after: velo({
            thursday:
                '<div class="box" id="thursday">Thursday evenings until 20:00.</div>',
        }),
        holds: '#thursday',
    },
    'wrong hour': {
        before: velo({ saturday: 'Saturday, 9:00 to 31:00.' }),
        after: velo(),
        holds: '#saturday',
    },
    'phones only': {
        before: velo({ css: GONE_ON_PHONES }),
        after: velo(),
        holds: '#ask .go',
        phoneOnly: true,
    },
    'phones only, nothing that moves': {
        before: velo({ live: '', css: GONE_ON_PHONES }),
        after: velo({ live: '' }),
        holds: '#ask .go',
        phoneOnly: true,
    },
    'nothing visible, a clock and a quote': {
        before: velo(),
        after: `${velo()}<!-- tidied -->`,
        holds: null,
    },
    'only the clock rewritten': {
        before: velo(),
        after: velo().replace('const t=', 'const  t='),
        holds: null,
    },
}
