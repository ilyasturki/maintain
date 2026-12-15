import type { Config } from 'prettier'

const config: Config = {
    plugins: ['prettier-plugin-svelte'],
    experimentalTernaries: true,
    experimentalOperatorPosition: 'start',
    tabWidth: 4,
    semi: false,
    singleQuote: true,
}

export default config
