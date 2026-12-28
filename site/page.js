const reduced = matchMedia('(prefers-reduced-motion: reduce)')

const from = (y) => [{ transform: `translateY(${y}px)` }, { transform: 'none' }]

// The good piece goes into the page while the broken one is taken out.
for (const scene of document.querySelectorAll('[data-swap]')) {
    const over = scene.querySelector('.over')
    const gap = scene.querySelector('.gap')
    const loose = scene.querySelector('.offer')
    const piece = loose.querySelector('.app')
    const swap = () => {
        const old = over.lastElementChild
        const fresh = piece.firstElementChild
        const below = scene.querySelectorAll('.words, .under')
        const tops = [...below].map((el) => el.getBoundingClientRect().top)
        const a = old.getBoundingClientRect()
        const b = piece.getBoundingClientRect()
        over.style.zIndex = gap.style.zIndex = 'auto'
        old.classList.remove('hot')
        fresh.classList.add('hot', 'fresh')
        fresh.style.minHeight = `${old.offsetHeight}px`
        old.replaceWith(fresh)
        piece.append(old)
        loose.classList.add('out')
        if (reduced.matches) return
        const timing = { duration: 1100, easing: 'cubic-bezier(.5,0,.1,1)' }
        fresh.animate(
            [
                {
                    transform: `translateY(${b.top - a.top}px)`,
                    clipPath: `inset(0 ${innerWidth - b.right}px 0 ${b.left}px)`,
                },
                { transform: 'none', clipPath: 'inset(0)' },
            ],
            timing,
        )
        loose.animate(from(a.top - b.top), timing)
        below.forEach((el, i) =>
            el.animate(from(tops[i] - el.getBoundingClientRect().top), timing),
        )
    }
    if (reduced.matches) swap()
    else
        new IntersectionObserver(
            ([entry], eye) => {
                if (!entry.isIntersecting) return
                eye.disconnect()
                setTimeout(swap, 2200)
            },
            { rootMargin: '0px 0px -15% 0px', threshold: 0.6 },
        ).observe(loose)
}

for (const form of document.querySelectorAll('form')) {
    const field = form.querySelector('[data-check]')
    if (!field) continue
    const note = form.querySelector('.note')
    field.addEventListener('input', () => (note.textContent = ''))
    form.addEventListener('submit', (event) => {
        if (
            /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/\S*)?$/i.test(
                field.value.trim(),
            )
        )
            return
        event.preventDefault()
        note.textContent = 'An address looks like my-app.com'
        field.focus()
    })
}
