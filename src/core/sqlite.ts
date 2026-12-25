import { Database, type DatabaseOptions } from 'bun:sqlite'
import { allow } from './disk.ts'

export function openDatabase(
    path: string,
    options?: DatabaseOptions,
): Database {
    if (path !== ':memory:') allow(path)
    return new Database(path, options)
}
