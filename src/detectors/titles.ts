import { basename } from 'node:path'

const one = (n: number, single: string, many: string): string =>
    n === 1 ? single : `${n} ${many}`

const named = (path: string): string => basename(path)

const RUNTIMES: Record<string, string> = {
    node: 'Node.js',
    python: 'Python',
    go: 'Go',
    rust: 'Rust',
}

const some = (names: string[]): string =>
    `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`

export const newerWords = {
    major: (names: string[]): string =>
        `A new major version of ${some(names)} can change how your app works, so it is done on its own.`,
    small: (names: string[]): string =>
        `Newer versions of ${some(names)} should not change how your app works.`,
}

export const titles = {
    updates: (n: number) =>
        `Update ${one(n, '1 building block', 'building blocks')}`,
    newVersion: (name: string, version: string) =>
        `Move ${name} to its new version ${version}`,
    newVersions: (n: number) =>
        `Move ${n} building blocks to new major versions`,
    vulnerable: (names: string[]) =>
        names.length === 1 ?
            `Close a security hole in ${names[0]}`
        :   `Close security holes in ${names.length} building blocks`,
    unmaintained: (names: string[]) =>
        names.length === 1 ?
            `${names[0]} is no longer looked after by its authors`
        :   `${names.length} building blocks are no longer looked after by their authors`,
    vulnerableMajor: (names: string[]) =>
        names.length === 1 ?
            `Closing the security hole in ${names[0]} takes a bigger change`
        :   `Closing the security holes in ${names.length} building blocks takes a bigger change`,
    secretInFile: (path: string) =>
        `A password or key is written in the code, in ${named(path)}`,
    testSecret: (path: string) =>
        `${named(path)} holds what looks like a made-up password for tests`,
    secretFile: (path: string) =>
        `A file with passwords or keys is kept with the code: ${named(path)}`,
    pastSecret: (path: string) =>
        `A password or key can still be read in an old version of ${named(path)}`,
    publishingRisk: () =>
        'The steps that check and publish your app have a security weakness',
    outsideSteps: () =>
        'Outside tools that publish your app could change without notice',
    noVersionRecord: () =>
        'Your app does not record which versions of its building blocks it uses',
    versionRecordOld: () =>
        'The recorded versions of your building blocks are out of date',
    oldTool: (name: string, days: number) =>
        `The tool ${name} your app is built with is ${days} days old`,
    oldToolParts: (name: string) =>
        `The tool ${name} your app is built with relies on old parts`,
    buildWouldFail: () =>
        'Your app can no longer be built since its building blocks last changed',
    unsupported: (runtime: string, version: string) =>
        `${RUNTIMES[runtime] ?? runtime} ${version}, which your app runs on, no longer gets security repairs`,
    checksFailing: () => "Your app's own checks are failing",
    checksRetiring: () =>
        "Your app's checks rely on a tool version that is being retired",
    checksUnreliable: () => "Your app's checks sometimes fail for no reason",
    nothingChecks: () => 'Nothing checks your app when it changes',
    checksSilent: (days: number) =>
        `Your app changed, but its checks have not run in ${days} days`,
    updatesStuck: (times: number) =>
        `Automatic updates have failed ${times} times in a row`,
    updateReady: (names: string[]) =>
        `Bring in the ready update of ${some(names)}`,
    updateHeld: () => 'An update passes the checks but waits for your decision',
    updateFailing: () => "A ready-made update does not pass your app's checks",
    updateDead: (moves: string[], number: number) =>
        moves.length > 0 ?
            `Clear away the old update of ${some(moves)}, no longer needed`
        :   `Clear away old update number ${number}, no longer needed`,
    changeWaiting: (days: number) =>
        `A proposed change has been waiting for ${days} days`,
}
