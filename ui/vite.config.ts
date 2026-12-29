import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'
import { BRAND } from '../src/core/brand.ts'

export default defineConfig({
    root: import.meta.dirname,
    plugins: [
        svelte(),
        {
            name: 'brand',
            transformIndexHtml: (html) => html.replace('%BRAND%', BRAND),
            // What an iPhone's home screen reads.
            generateBundle() {
                this.emitFile({
                    type: 'asset',
                    fileName: 'look/manifest.webmanifest',
                    source: JSON.stringify({
                        name: BRAND,
                        short_name: BRAND,
                        start_url: '/',
                        display: 'standalone',
                        background_color: '#ffdf4a',
                        theme_color: '#ffdf4a',
                        icons: [192, 512].map((size) => ({
                            src: `/look/icon-${size}.png`,
                            sizes: `${size}x${size}`,
                            type: 'image/png',
                        })),
                    }),
                })
            },
        },
    ],
    build: { outDir: 'dist', emptyOutDir: true },
    server: { proxy: { '/api': 'http://127.0.0.1:4680' } },
})
