export const GITIGNORES: Record<string, string> = {
    bun: 'node_modules/\ndist/\nbuild/\ncoverage/\n.env\n.env.*\n!.env.example\n*.log\n.DS_Store\n',
    default: '.env\n.env.*\n!.env.example\n*.log\n.DS_Store\n',
    go: '/bin/\n/dist/\n*.test\n*.out\n.env\n.DS_Store\n',
    nix: 'result\nresult-*\n.direnv/\n.env\n.DS_Store\n',
    node: 'node_modules/\ndist/\nbuild/\ncoverage/\n.env\n.env.*\n!.env.example\n*.log\n.DS_Store\n',
    python: '__pycache__/\n*.py[cod]\n.venv/\nvenv/\n*.egg-info/\ndist/\nbuild/\n.pytest_cache/\n.env\n.DS_Store\n',
    rust: 'target/\n.env\n.DS_Store\n',
}
