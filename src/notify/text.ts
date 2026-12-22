import type { Db } from '../core/db.ts'
import { isPlain, whatOf } from '../api/sentences.ts'
import { getChange, openQuestion } from '../core/changes.ts'
import { missingTool } from '../core/scan.ts'
import type { Finding } from '../core/finding.ts'
import { laneOf } from '../core/focus.ts'

export function findingLink(
    baseUrl: string | null,
    findingId: string,
): string | null {
    return baseUrl ? `${baseUrl}/#/changes/${findingId}` : null
}

export function appLink(baseUrl: string | null, appId: string): string | null {
    return baseUrl ? `${baseUrl}/#/apps/${appId}` : null
}

const ADVISORY_ID =
    /\b(?:GHSA(?:-[a-z0-9]{4}){3}|CVE-\d{4}-\d+|OSV-\d{4}-\d+|PYSEC-\d{4}-\d+|RUSTSEC-\d{4}-\d+|GO-\d{4}-\d+)\b/gi

export function plain(text: string): string {
    return text
        .replace(ADVISORY_ID, '')
        .replace(/\(\s*[,;]?\s*\)|\[\s*\]/g, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([,.;:])/g, '$1')
        .replace(/^[\s:,\-–—]+|[\s:,\-–—]+$/g, '')
}

const ended = (text: string): string =>
    /[.!?]$/.test(text) ? text : `${text}.`

const what = (db: Db, finding: Finding): string =>
    plain(whatOf(finding, getChange(db, finding.id)))

export function needsSentence(db: Db, finding: Finding): string {
    const question = openQuestion(db, finding.id)
    if (question) return ended(`A question for you: ${plain(question.text)}`)
    const start =
        finding.state === 'proposed' ? 'A change is ready for you'
        : finding.mergedSha ?
            'Your site does not work as it should since this change'
        :   'Something did not work and needs you'
    const then =
        finding.state === 'needs_you' && finding.mergedSha ?
            ' You can undo it on its page.'
        :   ''
    return `${ended(`${start}: ${what(db, finding)}`)}${then}`
}

export const doneSentence = (db: Db, finding: Finding): string =>
    ended(`Went online: ${what(db, finding)}`)

export const undoneSentence = (db: Db, finding: Finding): string =>
    ended(`Undone because something broke: ${what(db, finding)}`)

export const failedSentence = (db: Db, finding: Finding): string =>
    ended(`Could not be done, and nothing was changed: ${what(db, finding)}`)

export function foundSentence(finding: Finding): string {
    const title = plain(finding.title)
    const said =
        isPlain(title) ? title
        : laneOf(finding) === 'security' ? 'a security hole'
        : 'something that does not work'
    return ended(`A serious problem was found: ${said}`)
}

export function plainReason(error: string | null): string {
    const line = (error ?? 'unknown error').split('\n')[0] ?? ''
    if (/not logged in|gh auth login|Bad credentials|HTTP 401/i.test(line))
        return 'GitHub is not signed in'
    const tool = missingTool(line)
    if (tool) return `${tool} is not installed`
    const said = line.replace(/^[\w/.-]+ on [\w./-]+: /, '').slice(0, 100)
    return isPlain(said) ? said : 'something went wrong on the way'
}
