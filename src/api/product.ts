import type { EngineId } from '../agent/engine.ts'
import type { SignIn } from '../agent/sign-in.ts'
import type { WayIn } from '../core/settings.ts'
import type {
    ChangeState,
    Focus,
    Freedom,
    StepName as Step,
} from '../core/types.ts'

export type { ChangeState, EngineId, Focus, Freedom, SignIn, Step, WayIn }

type Iso = string

export type StoppedBecause =
    'paused' | 'blocked' | 'limit' | 'spent' | 'no-ai' | 'no-app' | 'busy'

export type ChangeKind = 'update' | 'repair' | 'new'

export type AppState = 'working' | 'calling' | 'resting' | 'paused' | 'new'

export type NowItem = {
    projectId: string
    changeId: string | null
    what: string
    step: Step | null
    stepStartedAt: Iso | null
}

export type NextItem = {
    at: Iso | null
    projectId: string | null
    sentence: string
}

// What a page says about the whole, with the command to run when there is one.
export type Headline = {
    head: string
    line: string | null
    command: string | null
}

export type Status = Headline & {
    // Nothing pressed here changes anything.
    dry: boolean
    running: boolean
    // Everything at once, not each app on its own.
    paused: boolean
    sentence: string
    now: NowItem[]
    next: NextItem | null
    stoppedBecause: StoppedBecause | null
    // An app can go no further until its folder is back.
    folderGone: boolean
}

export type Ai = {
    engine: EngineId
    installed: boolean
    connected: boolean
    account: string | null
    plan: string | null
    billing: 'plan' | 'key' | null
    // Only a key given on the page can be removed there.
    keyGiven: boolean
    model: string
    usedPercent: number | null
    stopAtPercent: number
    resetsAt: Iso | null
    // Set only when an API key pays: what a day may cost, and what today already did.
    dailyUsd: number | null
    spentTodayUsd: number | null
    note: string | null
    problem: { sentence: string; command: string | null } | null
}

export type EngineChoice = Pick<
    Ai,
    | 'engine'
    | 'installed'
    | 'connected'
    | 'account'
    | 'plan'
    | 'billing'
    | 'note'
    | 'problem'
> & { chosen: boolean }

// What the page may offer here to give an AI: hosted, the host decides.
export type WaysIn = {
    ways: { way: WayIn; connected: boolean; installed: boolean }[]
    // What a day may cost at most when a key pays.
    dailyUsd: number
    // On a machine the person does not hold: no folder, no command.
    hosted: boolean
}

// `retryAt` is set only while the program that will try again is running.
export type Delivery = {
    state: 'sent' | 'live' | 'saved' | 'failed'
    sentence: string
    note: string | null
    at: Iso
}

export type Failure = { sentence: string; next: string; retryAt: Iso | null }

export type Question = {
    id: number
    text: string
    options: string[]
    answer: string | null
    askedAt: Iso
    answeredAt: Iso | null
}

export type NeedsYou = {
    type: 'ready' | 'question' | 'idea' | 'failure'
    projectId: string
    changeId: string
    what: string
    why: string
    // It was made again since it was last shown, and `why` says so.
    madeAnew: boolean
    // As in `Change`.
    made: string | null
    // What is updated and between which versions, to tell alike changes apart; null for no update.
    versions: string | null
    since: Iso
    question: Question | null
    failure: Failure | null
    // Something broken seen while doing another change, not an idea.
    noticed: boolean
    // What it is about stopped the app, seen online.
    stopped: boolean
    costShare: number | null
    // The other apps the same change is ready for: one yes can answer them all.
    same: {
        projectId: string
        changeId: string
        made: string | null
        versions: string | null
    }[]
}

export type ProjectCard = {
    id: string
    name: string
    url: string | null
    picture: string | null
    focus: Focus | null
    freedom: Freedom
    state: AppState
    line: string
    // Nice to have, waiting for a yes nobody has to give.
    suggestions: number
    // `line` tells only its usual rest, nothing its owner needs under every window.
    quiet: boolean
    // Whether the last check of its address passed; null before one, or with no address.
    checked: boolean | null
}

export type ChangeSummary = {
    id: string
    projectId: string
    what: string
    why: string
    kind: ChangeKind
    state: ChangeState
    at: Iso
    asked: boolean
    canUndo: boolean
    failure: Failure | null
    // One sentence on what comes next, or what it waits for; null when nothing does.
    next: string | null
}

export type Home = {
    now: Iso
    status: Status
    ai: Ai
    triesADay: number
    needsYou: NeedsYou[]
    apps: ProjectCard[]
    done: ChangeSummary[]
    doneSince: Iso
    startWith: string | null
}

// The whole page's picture, and the rows of it that differ.
export type Side = {
    image: string
    width: number
    height: number
    top: number
    bottom: number
}
export type Piece = { before: Side; after: Side }
export type Place = {
    route: string
    phone: Piece | null
    computer: Piece | null
}

// The app as it is online.
export type Pages = {
    phone: string | null
    computer: string | null
    takenAt: Iso
    address: string
}

// The last check, holding only what was really done.
export type Tried = {
    at: Iso
    ok: boolean
    items: { text: string; ok: boolean }[]
}

export type Project = ProjectCard & {
    pages: Pages | null
    tried: Tried | null
    // One sentence on what it does now, or what it waits for; null without a job.
    says: string | null
    rules: string[]
    // Set when it has no checks of its own; `opens` is false when it is not seen to open either.
    unproven: { opens: boolean; ask: string; asked: string | null } | null
    // What each rule holds back, in the same order; null when it holds nothing back now.
    ruleKeeps: (string | null)[]
    pausedAt: Iso | null
    startedAt: Iso | null
    // The setting it cannot start without, and the names of those already given. Values are never sent back.
    needsSetting: string | null
    // Why it does not work as it is, when something else than a setting is wrong.
    trouble: string | null
    // What is at risk online while it still answers.
    risk: string | null
    // Why its window shows a drawing; null when it shows the app, or when `says` or `trouble` tells it.
    drawn: string | null
    // What is true of where the app is kept, said beside it.
    notes: string[]
    // The folder on this computer lacks what is online; `words` is for the AI the owner builds with, when no button can do it.
    folder: { sentence: string; words: string | null } | null
    settings: string[]
    needsYou: NeedsYou[]
    // Nice to have, and waiting for a yes nobody has to give.
    ideas: NeedsYou[]
    now: NowItem | null
    coming: ChangeSummary[]
    done: ChangeSummary[]
    next: NextItem | null
}

export type AgentRun = {
    id: number
    purpose: string
    engine: EngineId
    startedAt: Iso
    endedAt: Iso | null
    told: boolean
}

export type Told = {
    id: number
    kind: 'said' | 'did'
    at: Iso
    text: string
    // The file or the command it was about.
    on: string | null
}

// What the AI said and did in one run, in order.
export type RunStory = AgentRun & {
    projectId: string
    changeId: string
    what: string
    lines: Told[]
}

// The only part of the API that may hold technical words.
export type Technical = {
    title: string
    detail: string
    branch: string | null
    link: string | null
    commit: string | null
    files: { path: string; added: number; removed: number }[]
    checks: { name: string; result: 'yes' | 'no' | 'none' | 'not checked' }[]
    leftOut: string | null
    error: string | null
    runs: AgentRun[]
}

// What a change means for the person, in one or two short sentences a field.
export type Says = {
    // What it means for the people who use the app.
    title: string
    body: string
    // Set only while it waits for a yes.
    advice: 'yes' | 'no' | null
    // Answers « What is this? ».
    what: string
    // Empty once there is nothing left to say yes or no to.
    ifNo: string
}

// The reply to what the person wrote. Only `repeat` can lead to work, through `say/start`.
export type Said =
    | { kind: 'answer' | 'refused'; text: string }
    | { kind: 'repeat'; text: string; token: string }

export type Trial = {
    state: 'can' | 'starting' | 'open' | 'cannot'
    url: string | null
    why: string | null
}

export type Change = ChangeSummary & {
    // Never empty: built by the program when the AI wrote nothing that holds.
    says: Says
    // Names what is shown, for a yes to cover that and nothing made since; null when nothing is made.
    made: string | null
    idea: boolean
    step: Step | null
    stepStartedAt: Iso | null
    canStop: boolean
    // You stopped it, and the work is ending.
    stopping: boolean
    // What was checked, in a sentence or two; null when nothing could be.
    proof: string | null
    // One sentence for each rule that kept a part of it out.
    kept: string[]
    // What you said when you turned it down, which guides its next try.
    whys: string[]
    // One sentence when its page could not be seen with this change in it, or shows less than before.
    seen: string | null
    // One sentence when something in the app tried to give the AI orders.
    warning: string | null
    before: string | null
    after: string | null
    // Opening the changed app before saying yes; null where it cannot be offered. `why` is one sentence.
    trial: Trial | null
    // The part of the page to open on, as shares of the pictures' width since their heights may differ; null for the top.
    spot: { x: number; y: number; width: number; ratio: number } | null
    // Where on the page it happens; null when nothing is seen to change.
    place: Place | null
    // An estimate, in percent of the week's allowance; null when it cannot be told.
    costShare: number | null
    // Dollars, only when the AI is paid with a key.
    costUsd: number | null
    ifItGoesWrong: string
    question: Question | null
    delivery: Delivery | null
    technical: Technical
}

export type LiveEvent = {
    id: number
    at: Iso
    projectId: string | null
    changeId: string | null
    kind: 'step' | 'say' | 'tool' | 'command' | 'limit' | 'done' | 'state'
    sentence: string
    step: Step | null
    state: ChangeState | null
}

// `address` is empty when the app is a folder of this computer.
export type Chosen = { path: string; address: string; name: string }

export type PlanSentence = { sentence: string; kind: ChangeKind | 'look' }

export type Plan = {
    projectId: string | null
    path: string
    focus: Focus
    sentences: PlanSentence[]
    // How many changes it makes in a day without being asked.
    mostADay: number
    // Why nothing would start right away, null when it would.
    waits: string | null
}

export type FoundApp = {
    path: string
    name: string
    lastTouchedAt: Iso | null
    projectId: string | null
}

export type Setup = {
    needed: boolean
    ai: Ai
    // Every AI this can work with; a missing or signed-out one carries the command to run.
    engines: EngineChoice[]
    apps: FoundApp[]
    plan: Plan | null
}

export type SetupQuery = {
    dir?: string[]
    path?: string
    project?: string
    focus?: Focus
}

// `address` is what `/api/projects/add` takes.
export type Repository = {
    address: string
    name: string
    description: string | null
    private: boolean
    pushedAt: Iso | null
    url: string | null
    projectId: string | null
}

export type GitHub = {
    // `refused`: the person came back without saying yes. `waiting`: someone above them has to.
    // `removed`: it was connected, and GitHub no longer lets it in.
    state: 'connected' | 'refused' | 'waiting' | 'removed' | 'none'
    through: 'app' | 'token' | 'computer'
    canConnect: boolean
    account: string | null
    // The page of GitHub where the apps it may see are chosen.
    manage: string | null
    // Those looked after, and the one asked about, that it may not see: `owner/name`.
    uncovered: string[]
    sentence: string | null
}

export type Repositories = {
    connected: boolean
    problem: { sentence: string; command: string | null } | null
    repositories: Repository[]
}

export type Idle = { idle: boolean; nextWorkAt: Iso | null }

// The Last-Event-ID header works as `after`: later events are replayed, then live ones follow.
export type LiveQuery = { after?: number }

export type Telling = {
    // The public key this browser subscribes with.
    key: string
    // The addresses of the browsers that are told.
    devices: string[]
    mail: {
        // Whether this computer has a mail server to send with.
        offered: boolean
        address: string | null
        // The address is not confirmed yet.
        waiting: boolean
    }
    summary: { on: boolean; by: 'push' | 'mail'; hour: number }
    // Why the last message did not arrive.
    trouble: string | null
}

export type GetRoutes = {
    '/api/push': Telling
    '/api/home': Home
    '/api/projects/:id': Project
    '/api/changes/:id': Change
    '/api/changes/:id/runs/:run': RunStory
    '/api/setup': Setup
    '/api/ai': EngineChoice[]
    '/api/ways-in': WaysIn
    // The id is the attempt that `start` answered.
    '/api/ways-in/:id': SignIn
    '/api/repositories': Repositories
    // `?repository=owner/name` asks about one more.
    '/api/github': GitHub
    '/api/idle': Idle
    '/api/live': LiveEvent
    '/api/changes/:id/live': LiveEvent
}

export type PostRoutes = {
    '/api/push': {
        body:
            | {
                  subscription: {
                      endpoint: string
                      keys: { p256dh: string; auth: string }
                  }
              }
            | { forget: string }
        answer: Telling
    }
    '/api/summary': {
        body: Partial<Telling['summary']>
        answer: Telling
    }
    // A null address stops the mails.
    '/api/mail': { body: { address: string | null }; answer: Telling }
    // The address to lead the person to, or null when that was enough to connect.
    '/api/github/connect': { body: null; answer: { url: string | null } }
    '/api/ai/engine': { body: { engine: EngineChoice['engine'] }; answer: Ai }
    // Answers once the official program gave its address; a second start ends the first.
    '/api/ways-in/start': {
        body: { way: Exclude<WayIn, 'key'> }
        answer: SignIn
    }
    '/api/ways-in/:id/code': { body: { code: string }; answer: SignIn }
    '/api/ways-in/:id/stop': { body: null; answer: { stopped: true } }
    // Ends it too, unless the page looks at it again within seconds, as after a reload.
    '/api/ways-in/:id/leave': { body: null; answer: { left: true } }
    // Forgets the key or the sign-in that pays for it.
    '/api/ways-in/sign-out': {
        body: { engine: EngineChoice['engine'] }
        answer: Ai
    }
    // Checked once with who made it, kept, and never sent back.
    '/api/ways-in/key': { body: { key: string }; answer: Ai }
    '/api/setup/start': {
        body: {
            focus: Focus
            freedom?: Freedom
            url?: string
            // A first rule, kept before any work starts.
            rule?: string
        } & ({ path: string } | { address: string })
        answer: Project
    }
    // Looks at an app without looking after it: nothing is kept until it starts.
    '/api/setup/choose': {
        body: { address: string; url?: string; sure?: boolean }
        answer: Chosen
    }
    '/api/projects/add': {
        body: {
            address: string
            focus?: Focus
            freedom?: Freedom
            url?: string
        }
        answer: Project
    }
    // `sure` keeps an address that could not be opened, refused with a 409 without it.
    '/api/projects/:id/url': {
        body: { url: string | null; sure?: boolean }
        answer: Project
    }
    '/api/projects/:id/remove': { body: null; answer: { removed: true } }
    '/api/projects/:id/setting': {
        body: { name: string; value: string }
        answer: Project
    }
    '/api/work': { body: null; answer: Idle }
    '/api/delete': {
        body: { confirm: 'delete everything' }
        answer: { deleted: true }
    }
    '/api/projects/:id/start': { body: { focus: Focus }; answer: Project }
    '/api/projects/:id/focus': { body: { focus: Focus }; answer: Project }
    '/api/projects/:id/freedom': { body: { freedom: Freedom }; answer: Project }
    '/api/projects/:id/rules': { body: { rules: string[] }; answer: Project }
    // Adds what is online to the folder on this computer, only when nothing there is lost.
    '/api/projects/:id/folder': { body: null; answer: Project }
    '/api/projects/:id/pause': { body: null; answer: Project }
    '/api/projects/:id/resume': { body: null; answer: Project }
    '/api/projects/:id/ask': { body: { text: string }; answer: Change }
    // Refused with a plain sentence while the AI cannot be asked: the person keeps their text.
    '/api/projects/:id/say': {
        body: { text: string; about?: string }
        answer: Said
    }
    '/api/projects/:id/say/start': { body: { token: string }; answer: Change }
    // One yes for the same change on several apps.
    // `made` holds, by change, what the page showed of it.
    '/api/together': {
        body: { ids: string[]; made?: Record<string, string | null> }
        answer: Together
    }
    '/api/changes/:id/accept': { body: null; answer: Change }
    '/api/changes/:id/refuse': { body: { reason?: string }; answer: Change }
    '/api/changes/:id/why': {
        body: { text: string; always?: boolean }
        answer: Change
    }
    '/api/changes/:id/answer': {
        body: { questionId: number; answer: string }
        answer: Change
    }
    '/api/changes/:id/stop': { body: null; answer: Change }
    '/api/changes/:id/online': {
        body: { made?: string | null } | null
        answer: Change
    }
    '/api/changes/:id/undo': { body: { reason?: string }; answer: Change }
    '/api/changes/:id/retry': { body: null; answer: Change }
    '/api/changes/:id/try/stop': { body: null; answer: Change }
    '/api/ai/stop': { body: { percent: number }; answer: Home }
    '/api/ai/daily': { body: { usd: number }; answer: Home }
    '/api/home/pause': { body: null; answer: Home }
    '/api/home/resume': { body: null; answer: Home }
}

export type Together = {
    done: number
    refused: { projectId: string; sentence: string }[]
}

export type ProductError = { error: string }
