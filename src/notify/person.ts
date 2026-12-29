import { createHash, randomBytes } from 'node:crypto'
import type { Clock } from '../api/when.ts'
import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { type PushKey, type Subscription, newKey } from './push.ts'

export type Device = Subscription & { origin: string }

export type Address = {
    address: string
    // Where the person reads this from, for the links when no address is set.
    origin: string
    // Opens both links of its mails: the one that confirms and the one that stops.
    token: string
    confirmed: boolean
    at: string
}

export type Morning = {
    on: boolean
    by: 'push' | 'mail'
    hour: number
    // The last day whose turn was taken, sent or not.
    day: string | null
    // The last event already summed up.
    cursor: number
}

export type Person = {
    devices: Device[]
    mail: Address | null
    morning: Morning
    // The clock of the browser that last set something up here.
    clock: Clock
    // Why the last message did not arrive, null once one did.
    trouble: string | null
}

export const PERSON_KEY = 'person'
export const PUSH_KEY = 'push_key'
const MOST_DEVICES = 20

const NOBODY: Person = {
    devices: [],
    mail: null,
    morning: { on: false, by: 'push', hour: 8, day: null, cursor: 0 },
    clock: { twelve: false },
    trouble: null,
}

export function readPerson(db: Db): Person {
    const kept = JSON.parse(getMeta(db, PERSON_KEY) ?? 'null') as Person | null
    return kept ?? structuredClone(NOBODY)
}

export function changePerson(db: Db, change: (person: Person) => void): Person {
    return db.transaction(() => {
        const person = readPerson(db)
        change(person)
        setMeta(db, PERSON_KEY, JSON.stringify(person))
        return person
    })()
}

export function pushKey(db: Db): PushKey {
    return db.transaction(() => {
        const kept = getMeta(db, PUSH_KEY)
        if (kept) return JSON.parse(kept) as PushKey
        const made = newKey()
        setMeta(db, PUSH_KEY, JSON.stringify(made))
        return made
    })()
}

export const channelOf = (device: Subscription): string =>
    `push:${createHash('sha256').update(device.endpoint).digest('hex').slice(0, 16)}`

export function addDevice(db: Db, device: Device): void {
    changePerson(db, (person) => {
        person.devices = [
            ...person.devices.filter((d) => d.endpoint !== device.endpoint),
            device,
        ].slice(-MOST_DEVICES)
        person.trouble = null
    })
}

export function forgetDevice(db: Db, endpoint: string): void {
    changePerson(db, (person) => {
        person.devices = person.devices.filter((d) => d.endpoint !== endpoint)
    })
}

export const newToken = (): string => randomBytes(24).toString('base64url')
