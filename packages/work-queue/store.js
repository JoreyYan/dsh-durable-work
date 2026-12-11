/** Durable jobs and the conversation each one belongs to. */
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Owner } from './owner.js'

const VERSION = 1
/** A finished job is announced again after a crash only while the news is fresh. */
const ANNOUNCE_WITHIN_MS = 86_400_000

const parse = text => text === null ? undefined : JSON.parse(text)
const view = row => row && {
  id: row.id, user: row.user, source: row.source, eventId: row.event_id, prompt: row.prompt, lane: row.lane,
  session: row.session_key, sessionId: row.session_id, context: parse(row.context), reply: parse(row.reply),
  state: row.state, attempts: row.attempts, runAt: row.run_at, createdAt: row.created_at,
  startedAt: row.started_at ?? undefined, endedAt: row.ended_at ?? undefined,
  result: row.result ?? undefined, error: row.error ?? undefined, messages: JSON.parse(row.messages),
}

export class JobStore {
  constructor(path, { now = Date.now } = {}) {
    this.now = now
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
    const { user_version: found } = this.db.prepare('PRAGMA user_version').get()
    if (found > VERSION) { this.db.close(); throw new Error(`${path} was written by a newer dsh-work-queue`) }
    this.db.exec(`CREATE TABLE IF NOT EXISTS sessions(key TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, user TEXT NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL,
        prompt TEXT NOT NULL, lane TEXT NOT NULL, session_key TEXT NOT NULL, session_id TEXT NOT NULL,
        context TEXT, reply TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER,
        lease_until INTEGER, owner TEXT, messages TEXT NOT NULL DEFAULT '[]', result TEXT, error TEXT,
        announced INTEGER NOT NULL DEFAULT 0,
        UNIQUE(source,event_id));
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state,lane,run_at);
      CREATE INDEX IF NOT EXISTS jobs_session ON jobs(session_id,state);
      PRAGMA user_version=${VERSION}`)
    this.owner = new Owner(this.db, { now })
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  get(id) { return view(this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id)) }

  list({ state, user, limit = 100 } = {}) {
    return this.db.prepare(`SELECT * FROM jobs WHERE (? IS NULL OR state=?) AND (? IS NULL OR user=?) ORDER BY rowid DESC LIMIT ?`)
      .all(state ?? null, state ?? null, user ?? null, user ?? null, limit).map(view)
  }

  sessionId(key) {
    this.db.prepare('INSERT OR IGNORE INTO sessions VALUES(?,?)').run(key, randomUUID())
    return this.db.prepare('SELECT id FROM sessions WHERE key=?').get(key).id
  }

  /** The job running in one session, if any. */
  running(sessionId) {
    return view(this.db.prepare(`SELECT * FROM jobs WHERE session_id=? AND state='running'`).get(sessionId))
  }

  /** Take in one event. The same event delivered again returns the job it already became. */
  accept({ user, source, eventId, prompt, lane, session = user, context = null, reply = null, runAt = this.now() }) {
    return this.transaction(() => {
      const { changes } = this.db.prepare(`INSERT OR IGNORE INTO jobs
        (id,user,source,event_id,prompt,lane,session_key,session_id,context,reply,run_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(randomUUID(), user, source, eventId, prompt, lane, session, this.sessionId(session),
          context && JSON.stringify(context), reply && JSON.stringify(reply), runAt, this.now())
      const job = view(this.db.prepare('SELECT * FROM jobs WHERE source=? AND event_id=?').get(source, eventId))
      if (job.user !== user || job.prompt !== prompt) {
        throw new Error(`Event ${eventId} from ${source} was already accepted with different content`)
      }
      return { job, duplicate: changes === 0 }
    })
  }

  /** Put jobs of dead or stalled processes back in line; give up on those out of attempts. */
  recover(maxAttempts) {
    return this.transaction(() => {
      this.owner.reap()
      this.db.prepare(`UPDATE jobs SET state='pending',owner=NULL,lease_until=NULL
        WHERE state='running' AND (lease_until<=? OR owner NOT IN (SELECT id FROM owners))`).run(this.now())
      this.db.prepare(`UPDATE jobs SET state='failed',ended_at=?,error=COALESCE(error,'the process stopped on every attempt')
        WHERE state='pending' AND attempts>=?`).run(this.now(), maxAttempts)
    })
  }

  /** Start the next due job of one lane. A session never runs two jobs at once, whatever their lanes. */
  claim(lane, leaseMs) {
    return this.transaction(() => {
      const now = this.now()
      const row = this.db.prepare(`SELECT id FROM jobs j WHERE state='pending' AND lane=? AND run_at<=?
        AND NOT EXISTS(SELECT 1 FROM jobs r WHERE r.session_id=j.session_id AND r.state='running')
        ORDER BY run_at,rowid LIMIT 1`).get(lane, now)
      if (!row) return
      this.db.prepare(`UPDATE jobs SET state='running',owner=?,lease_until=?,attempts=attempts+1,
        started_at=COALESCE(started_at,?) WHERE id=?`).run(this.owner.id, now + leaseMs, now, row.id)
      return this.get(row.id)
    })
  }

  _mine(sql, id, ...values) {
    return this.db.prepare(`UPDATE jobs SET ${sql} WHERE id=? AND state='running' AND owner=?`)
      .run(...values, id, this.owner.id).changes === 1
  }

  /** Extend the lease. False when the job is no longer ours: it was cancelled or taken over. */
  renew(id, leaseMs) { return this._mine('lease_until=?', id, this.now() + leaseMs) }
  remember(id, messages) { return this._mine('messages=?', id, JSON.stringify(messages)) }
  complete(id, result) { return this._mine(`state='done',result=?,error=NULL,ended_at=?,owner=NULL,lease_until=NULL`, id, result, this.now()) }
  fail(id, error) { return this._mine(`state='failed',error=?,ended_at=?,owner=NULL,lease_until=NULL`, id, error, this.now()) }
  retry(id, error, at) { return this._mine(`state='pending',error=?,run_at=?,owner=NULL,lease_until=NULL`, id, error, at) }
  /** Hand a job back unfinished, without using up an attempt. */
  release(id) { return this._mine(`state='pending',attempts=attempts-1,owner=NULL,lease_until=NULL`, id) }

  cancel(id) {
    return this.db.prepare(`UPDATE jobs SET state='cancelled',ended_at=?,owner=NULL,lease_until=NULL
      WHERE id=? AND state IN ('pending','running')`).run(this.now(), id).changes === 1
  }

  /** Finished jobs nobody has been told about yet. */
  unannounced() {
    return this.db.prepare(`SELECT * FROM jobs WHERE state IN ('done','failed') AND announced=0 AND ended_at>? ORDER BY ended_at LIMIT 50`)
      .all(this.now() - ANNOUNCE_WITHIN_MS).map(view)
  }
  announced(id) { this.db.prepare('UPDATE jobs SET announced=1 WHERE id=?').run(id) }

  /** Per lane: what is waiting and running, and how long jobs started lately had waited. */
  stats(sinceMs = 86_400_000) {
    const lanes = {}
    const lane = name => lanes[name] ??= { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, waits: [] }
    const since = this.now() - sinceMs
    for (const row of this.db.prepare(`SELECT lane,state,COUNT(*) n FROM jobs WHERE state IN ('pending','running') OR ended_at>=? GROUP BY lane,state`).all(since)) lane(row.lane)[row.state] = row.n
    for (const row of this.db.prepare('SELECT lane,started_at-run_at w FROM jobs WHERE started_at>=? AND attempts=1 ORDER BY w').all(since)) lane(row.lane).waits.push(Math.max(0, row.w))
    return Object.fromEntries(Object.entries(lanes).map(([name, { waits, ...counts }]) => [name, { ...counts,
      waitP50Ms: waits[Math.floor(waits.length * 0.5)] ?? 0, waitP95Ms: waits[Math.floor(waits.length * 0.95)] ?? 0 }]))
  }

  prune(olderThanMs) {
    return this.db.prepare(`DELETE FROM jobs WHERE state IN ('done','failed','cancelled') AND ended_at<?`).run(this.now() - olderThanMs).changes
  }

  close() { this.owner.close(); this.db.close() }
}
