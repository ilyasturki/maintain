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
}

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
}
