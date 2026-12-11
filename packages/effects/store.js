/** Durable write receipts. One row per write; the row is on disk before the write is dispatched.
 *
 *   running  dispatched by a live process, no outcome yet
 *   unknown  it may or may not have landed (lost reply, timeout, crash)
 *   landed   it happened
 *   absent   it did not happen, so it may be tried again
 */
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Owner } from './owner.js'

const VERSION = 1

/** JSON with sorted keys, so the same arguments always produce the same text. */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

export const digest = (...parts) => createHash('sha256').update(canonical(parts)).digest('hex').slice(0, 32)

const view = row => row && {
  id: row.id, tool: row.tool, group: row.grp, key: row.keyv, state: row.state,
  args: JSON.parse(row.args), value: row.value === null ? undefined : JSON.parse(row.value),
  reason: row.reason ?? undefined, sessionId: row.session_id ?? undefined,
  createdAt: row.created_at, endedAt: row.ended_at ?? undefined, checks: row.checks, nextCheckAt: row.next_check_at,
}

export class ReceiptStore {
  constructor(path, { now = Date.now } = {}) {
    this.now = now
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
    const { user_version: found } = this.db.prepare('PRAGMA user_version').get()
    if (found > VERSION) { this.db.close(); throw new Error(`${path} was written by a newer dsh-effects`) }
    this.db.exec(`CREATE TABLE IF NOT EXISTS receipts(
        id TEXT PRIMARY KEY, tool TEXT NOT NULL, grp TEXT NOT NULL, keyv TEXT,
        args TEXT NOT NULL, state TEXT NOT NULL, value TEXT, reason TEXT,
        session_id TEXT, owner TEXT, created_at INTEGER NOT NULL, ended_at INTEGER,
        checks INTEGER NOT NULL DEFAULT 0, next_check_at INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS receipts_open ON receipts(state,grp);
      PRAGMA user_version=${VERSION}`)
    this.owner = new Owner(this.db, { now })
    this.recover()
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  /** Writes whose process died are unknown: nobody is left to report their outcome. Returns how many. */
  recover() {
    return this.transaction(() => {
      this.owner.reap()
      return this.db.prepare(`UPDATE receipts SET state='unknown',ended_at=?,next_check_at=0,
        reason='the process stopped before the outcome was recorded'
        WHERE state='running' AND owner NOT IN (SELECT id FROM owners)`).run(this.now()).changes
    })
  }

  get(id) { return view(this.db.prepare('SELECT * FROM receipts WHERE id=?').get(id)) }

  /** Receipts in one state, oldest first. */
  list(state = 'unknown', limit = 100) {
    return this.db.prepare('SELECT * FROM receipts WHERE state=? ORDER BY created_at,rowid LIMIT ?').all(state, limit).map(view)
  }

  due() {
    return this.db.prepare(`SELECT * FROM receipts WHERE state='unknown' AND next_check_at<=? ORDER BY next_check_at LIMIT 20`)
      .all(this.now()).map(view)
  }

  /** Ask to start one write.
   * @returns {{go: object}|{replay: object}|{busy: object}|{blocked: object[]}} exactly one of these. */
  begin({ id, tool, group, key = null, args, sessionId = null }) {
    return this.transaction(() => {
      const prior = this.get(id)
      if (prior?.state === 'landed') return { replay: prior }
      if (prior?.state === 'running') return { busy: prior }
      // A keyed write only waits for unknown writes to the same key; an unkeyed one may have touched anything.
      const blocked = this.db.prepare(`SELECT * FROM receipts WHERE state='unknown' AND grp=?
        AND (id=? OR ? IS NULL OR keyv IS NULL OR keyv=?) ORDER BY created_at`).all(group, id, key, key).map(view)
      if (blocked.length) return { blocked }
      this.db.prepare(`INSERT INTO receipts(id,tool,grp,keyv,args,state,session_id,owner,created_at)
        VALUES(?,?,?,?,?,'running',?,?,?)
        ON CONFLICT(id) DO UPDATE SET state='running',value=NULL,reason=NULL,ended_at=NULL,checks=0,next_check_at=0,
          owner=excluded.owner,session_id=excluded.session_id`)
        .run(id, tool, group, key, JSON.stringify(args ?? null), sessionId, this.owner.id, this.now())
      return { go: this.get(id) }
    })
  }

  landed(id, value) {
    this.db.prepare(`UPDATE receipts SET state='landed',value=?,reason=NULL,ended_at=COALESCE(ended_at,?) WHERE id=?`)
      .run(value === undefined ? null : JSON.stringify(value), this.now(), id)
    return this.get(id)
  }

  absent(id, reason) {
    this.db.prepare(`UPDATE receipts SET state='absent',reason=?,ended_at=COALESCE(ended_at,?) WHERE id=? AND state<>'landed'`)
      .run(reason ?? null, this.now(), id)
    return this.get(id)
  }

  unknown(id, reason) {
    this.db.prepare(`UPDATE receipts SET state='unknown',reason=?,ended_at=?,next_check_at=0 WHERE id=? AND state='running'`)
      .run(reason ?? null, this.now(), id)
    return this.get(id)
  }

  /** A check that proved nothing: try again later, backing off to five minutes. */
  inconclusive(id, reason) {
    const { checks } = this.get(id)
    this.db.prepare(`UPDATE receipts SET checks=checks+1,next_check_at=?,reason=COALESCE(?,reason) WHERE id=? AND state='unknown'`)
      .run(this.now() + Math.min(300_000, 2_000 * 2 ** Math.min(checks, 8)), reason ?? null, id)
  }

  /** Forget settled receipts older than this. Unknown ones are never forgotten. */
  prune(olderThanMs) {
    return this.db.prepare(`DELETE FROM receipts WHERE state IN ('landed','absent') AND created_at<?`)
      .run(this.now() - olderThanMs).changes
  }

  close() { this.owner.close(); this.db.close() }
}
