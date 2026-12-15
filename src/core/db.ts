import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type Db = Database

export function homeDir(env: Record<string, string | undefined>): string {
    if (env.MAINTAIN_HOME) return env.MAINTAIN_HOME
    const state = env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
    return join(state, 'maintain')
}

export function configDir(env: Record<string, string | undefined>): string {
    const config = env.XDG_CONFIG_HOME || join(homedir(), '.config')
    return join(config, 'maintain')
}

type Migration = string | { sql: string; foreignKeysOff: true }

const MIGRATIONS: Migration[] = [
    `
    CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        remote TEXT,
        default_branch TEXT NOT NULL,
        stacks TEXT NOT NULL DEFAULT '[]',
        tier TEXT NOT NULL DEFAULT 'side' CHECK (tier IN ('prod', 'side', 'archived')),
        policy TEXT NOT NULL DEFAULT '{}',
        paused INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL
    );

    CREATE TABLE findings (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        watcher TEXT NOT NULL CHECK (watcher IN ('security', 'deps', 'ci', 'hygiene', 'review')),
        detector TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT 'null',
        fix TEXT NOT NULL CHECK (fix IN ('deterministic', 'agent', 'manual', 'none')),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'queued', 'fixing', 'proposed', 'merged', 'needs_you', 'gave_up', 'reverted', 'dismissed', 'resolved')),
        intent TEXT CHECK (intent IN ('approve', 'reject', 'undo', 'fix')),
        recipe TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        resolved_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        branch TEXT,
        pr_url TEXT,
        merged_sha TEXT
    );
    CREATE INDEX findings_app_state ON findings (app_id, state);
    CREATE INDEX findings_detector ON findings (app_id, detector);

    CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        app_id TEXT,
        finding_id TEXT,
        actor TEXT NOT NULL CHECK (actor IN ('watcher', 'runner', 'agent', 'user', 'daemon')),
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT 'null'
    );
    CREATE INDEX events_app ON events (app_id, id);
    CREATE INDEX events_finding ON events (finding_id, id);
    CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

    CREATE TABLE attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        outcome TEXT CHECK (outcome IN ('merged', 'proposed', 'failed_gate', 'agent_failed', 'parked', 'error')),
        how TEXT NOT NULL CHECK (how IN ('recipe', 'agent')),
        base_sha TEXT,
        head_sha TEXT,
        branch TEXT,
        pr_url TEXT,
        cost_usd REAL,
        agent_session TEXT,
        proofs TEXT NOT NULL DEFAULT '[]',
        diff TEXT,
        error TEXT,
        UNIQUE (finding_id, n)
    );

    CREATE TABLE runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        watcher TEXT NOT NULL,
        detector TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        ok INTEGER,
        error TEXT,
        found INTEGER
    );
    CREATE INDEX runs_app ON runs (app_id, id);
    `,
    `
    CREATE TABLE notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('immediate', 'digest', 'heartbeat')),
        finding_id TEXT,
        reason TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        priority TEXT NOT NULL DEFAULT 'default',
        payload TEXT NOT NULL DEFAULT 'null',
        created_at TEXT NOT NULL,
        sent_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        channels_done TEXT NOT NULL DEFAULT '[]'
    );
    CREATE UNIQUE INDEX notifications_once ON notifications (finding_id, reason) WHERE finding_id IS NOT NULL;
    CREATE INDEX notifications_pending ON notifications (sent_at) WHERE sent_at IS NULL;
    `,
    `
    ALTER TABLE findings ADD COLUMN hold INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE findings ADD COLUMN intent_reason TEXT;
    ALTER TABLE findings ADD COLUMN merged_at TEXT;
    ALTER TABLE findings ADD COLUMN merged_alone INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE findings ADD COLUMN watch TEXT CHECK (watch IN ('open', 'green', 'red', 'none'));
    `,
    `
    ALTER TABLE findings ADD COLUMN dismiss_reason TEXT;
    `,
    {
        foreignKeysOff: true,
        sql: `
    CREATE TABLE findings_new (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        watcher TEXT NOT NULL CHECK (watcher IN ('security', 'deps', 'ci', 'hygiene', 'review', 'prod')),
        detector TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT 'null',
        fix TEXT NOT NULL CHECK (fix IN ('deterministic', 'agent', 'manual', 'none')),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'queued', 'fixing', 'proposed', 'merged', 'needs_you', 'gave_up', 'reverted', 'dismissed', 'resolved')),
        intent TEXT CHECK (intent IN ('approve', 'reject', 'undo', 'fix')),
        recipe TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        resolved_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        branch TEXT,
        pr_url TEXT,
        merged_sha TEXT,
        hold INTEGER NOT NULL DEFAULT 0,
        intent_reason TEXT,
        merged_at TEXT,
        merged_alone INTEGER NOT NULL DEFAULT 0,
        watch TEXT CHECK (watch IN ('open', 'green', 'red', 'none')),
        dismiss_reason TEXT
    );
    INSERT INTO findings_new (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason)
        SELECT id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason FROM findings;
    DROP TABLE findings;
    ALTER TABLE findings_new RENAME TO findings;
    CREATE INDEX findings_app_state ON findings (app_id, state);
    CREATE INDEX findings_detector ON findings (app_id, detector);
    `,
    },
    {
        foreignKeysOff: true,
        sql: `
    CREATE TABLE findings_new (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        watcher TEXT NOT NULL CHECK (watcher IN ('security', 'deps', 'ci', 'hygiene', 'review', 'prod')),
        detector TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT 'null',
        fix TEXT NOT NULL CHECK (fix IN ('deterministic', 'agent', 'feature', 'manual', 'none')),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'queued', 'fixing', 'proposed', 'merged', 'needs_you', 'gave_up', 'reverted', 'dismissed', 'resolved')),
        intent TEXT CHECK (intent IN ('approve', 'reject', 'undo', 'fix')),
        recipe TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        resolved_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        branch TEXT,
        pr_url TEXT,
        merged_sha TEXT,
        hold INTEGER NOT NULL DEFAULT 0,
        intent_reason TEXT,
        merged_at TEXT,
        merged_alone INTEGER NOT NULL DEFAULT 0,
        watch TEXT CHECK (watch IN ('open', 'green', 'red', 'none')),
        dismiss_reason TEXT,
        dismiss_until TEXT
    );
    INSERT INTO findings_new (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason)
    SELECT id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason FROM findings;
    DROP TABLE findings;
    ALTER TABLE findings_new RENAME TO findings;
    CREATE INDEX findings_app_state ON findings (app_id, state);
    CREATE INDEX findings_detector ON findings (app_id, detector);

    CREATE TABLE reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('security', 'health', 'ideas')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed', 'limited', 'skipped')),
        head_sha TEXT,
        dossier_hash TEXT,
        dossier TEXT,
        prompt_version INTEGER,
        prompt_hash TEXT,
        model TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        kept INTEGER NOT NULL DEFAULT 0,
        dropped INTEGER NOT NULL DEFAULT 0,
        drops TEXT NOT NULL DEFAULT '{}',
        answer TEXT,
        error TEXT,
        manual INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX reviews_app ON reviews (app_id, kind, id);
    `,
    },
    `
    CREATE TABLE IF NOT EXISTS pushed (
        finding_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        PRIMARY KEY (finding_id, reason)
    );
    INSERT OR IGNORE INTO pushed (finding_id, reason)
        SELECT finding_id, reason FROM notifications WHERE finding_id IS NOT NULL AND reason IS NOT NULL;
    `,
    {
        foreignKeysOff: true,
        sql: `
    CREATE TABLE findings_new (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        watcher TEXT NOT NULL CHECK (watcher IN ('security', 'deps', 'ci', 'hygiene', 'review', 'prod', 'jobs')),
        detector TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT 'null',
        fix TEXT NOT NULL CHECK (fix IN ('deterministic', 'agent', 'feature', 'manual', 'none')),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'queued', 'fixing', 'proposed', 'merged', 'needs_you', 'gave_up', 'reverted', 'dismissed', 'resolved')),
        intent TEXT CHECK (intent IN ('approve', 'reject', 'undo', 'fix')),
        recipe TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        resolved_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        branch TEXT,
        pr_url TEXT,
        merged_sha TEXT,
        hold INTEGER NOT NULL DEFAULT 0,
        intent_reason TEXT,
        merged_at TEXT,
        merged_alone INTEGER NOT NULL DEFAULT 0,
        watch TEXT CHECK (watch IN ('open', 'green', 'red', 'none')),
        dismiss_reason TEXT,
        dismiss_until TEXT
    );
    INSERT INTO findings_new (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason, dismiss_until)
    SELECT id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason, dismiss_until FROM findings;
    DROP TABLE findings;
    ALTER TABLE findings_new RENAME TO findings;
    CREATE INDEX findings_app_state ON findings (app_id, state);
    CREATE INDEX findings_detector ON findings (app_id, detector);

    CREATE TABLE job_state (
        job TEXT NOT NULL,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        last_run TEXT,
        last_status TEXT,
        last_reason TEXT,
        last_found INTEGER,
        failures INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job, app_id)
    );

    CREATE TABLE job_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('check', 'agent')),
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'green', 'findings', 'ok', 'broken', 'limited', 'refused')),
        reason TEXT,
        found INTEGER NOT NULL DEFAULT 0,
        dropped INTEGER NOT NULL DEFAULT 0,
        drops TEXT NOT NULL DEFAULT '{}',
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        file_hash TEXT,
        prompt_hash TEXT,
        head_sha TEXT,
        model TEXT,
        answer TEXT,
        manual INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX job_runs_job ON job_runs (job, app_id, id);

    CREATE TABLE job_trust (
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        job TEXT NOT NULL,
        hash TEXT NOT NULL,
        trusted_at TEXT NOT NULL,
        PRIMARY KEY (app_id, job)
    );
    `,
    },
    {
        foreignKeysOff: true,
        sql: `
    CREATE TABLE findings_new (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        watcher TEXT NOT NULL CHECK (watcher IN ('security', 'deps', 'ci', 'hygiene', 'review', 'prod', 'jobs', 'release')),
        detector TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT 'null',
        fix TEXT NOT NULL CHECK (fix IN ('deterministic', 'agent', 'feature', 'merge-pr', 'manual', 'none')),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'queued', 'fixing', 'proposed', 'merged', 'needs_you', 'gave_up', 'reverted', 'dismissed', 'resolved')),
        intent TEXT CHECK (intent IN ('approve', 'reject', 'undo', 'fix')),
        recipe TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        resolved_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        branch TEXT,
        pr_url TEXT,
        merged_sha TEXT,
        hold INTEGER NOT NULL DEFAULT 0,
        intent_reason TEXT,
        merged_at TEXT,
        merged_alone INTEGER NOT NULL DEFAULT 0,
        watch TEXT CHECK (watch IN ('open', 'green', 'red', 'none')),
        dismiss_reason TEXT,
        dismiss_until TEXT
    );
    INSERT INTO findings_new (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason, dismiss_until)
    SELECT id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, intent, recipe, first_seen, last_seen, resolved_at, attempts, branch, pr_url, merged_sha, hold, intent_reason, merged_at, merged_alone, watch, dismiss_reason, dismiss_until FROM findings;
    DROP TABLE findings;
    ALTER TABLE findings_new RENAME TO findings;
    CREATE INDEX findings_app_state ON findings (app_id, state);
    CREATE INDEX findings_detector ON findings (app_id, detector);
    `,
    },
]

export const SCHEMA_VERSION = MIGRATIONS.length

export function openDb(path: string): Db {
    if (path !== ':memory:') mkdirSync(join(path, '..'), { recursive: true })
    const db = new Database(path, { create: true, strict: true })
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    migrate(db)
    return db
}

export function openHome(home: string): Db {
    return openDb(join(home, 'maintain.db'))
}

export function migrate(db: Db, upTo = MIGRATIONS.length): void {
    const current =
        db.query<{ user_version: number }, []>('PRAGMA user_version').get()
            ?.user_version ?? 0
    for (let version = current; version < upTo; version++) {
        const migration = MIGRATIONS[version] as Migration
        const sql = typeof migration === 'string' ? migration : migration.sql
        const rebuild = typeof migration !== 'string'
        if (rebuild) db.exec('PRAGMA foreign_keys = OFF')
        try {
            db.transaction(() => {
                db.exec(sql)
                db.exec(`PRAGMA user_version = ${version + 1}`)
                if (
                    rebuild
                    && db.query('PRAGMA foreign_key_check').all().length
                )
                    throw new Error(
                        `migration ${version + 1} broke a foreign key`,
                    )
            })()
        } finally {
            if (rebuild) db.exec('PRAGMA foreign_keys = ON')
        }
    }
}

export function schemaVersion(db: Db): number {
    return (
        db.query<{ user_version: number }, []>('PRAGMA user_version').get()
            ?.user_version ?? 0
    )
}
