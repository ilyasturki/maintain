import { SvelteMap } from 'svelte/reactivity'

export type Shot = {
    image: string
    width: number
    height: number
    // The colour of the page at its foot, for what the picture does not fill.
    ground: string
}

// A band of a page, in pixels of its picture.
export type Slice = {
    shot: Shot
    top: number
    bottom: number
    // How wide it is shown at most; as wide as there is room when not said.
    widest?: number
}

const known = new SvelteMap<string, Shot | null>()
const asked = new Set<string>()

function groundOf(img: HTMLImageElement): string {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const pen = canvas.getContext('2d')
    pen?.drawImage(img, 2, img.naturalHeight - 2, 1, 1, 0, 0, 1, 1)
    const [r, g, b] = pen?.getImageData(0, 0, 1, 1).data ?? [255, 255, 255]
    return `rgb(${r} ${g} ${b})`
}

// A picture that never comes is as good as none.
const PATIENCE = 4000
const never = (): Promise<never> =>
    new Promise((_, reject) => setTimeout(reject, PATIENCE))

async function open(image: string): Promise<void> {
    const img = new Image()
    img.src = image
    try {
        await Promise.race([img.decode(), never()])
        known.set(image, {
            image,
            width: img.naturalWidth,
            height: img.naturalHeight,
            ground: groundOf(img),
        })
    } catch {
        known.set(image, null)
    }
}

// Undefined while it opens, null when there is nothing to see.
export function shotOf(
    image: string | null | undefined,
): Shot | null | undefined {
    if (!image) return null
    if (!asked.has(image)) {
        asked.add(image)
        void open(image)
    }
    return known.get(image)
}
