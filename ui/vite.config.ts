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
        },
    ],
    build: { outDir: 'dist', emptyOutDir: true },
    server: { proxy: { '/api': 'http://127.0.0.1:4680' } },
})
