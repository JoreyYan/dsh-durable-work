/** Durable outgoing messages.
 *
 *   pending    waiting to be sent
 *   sending    handed to the channel by a live process
 *   unknown    it may or may not have gone out
 *   sent | failed   final
 */
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Owner } from './owner.js'

const VERSION = 1

const parse = text => text === null ? undefined : JSON.parse(text)
const view = row => row && {
  id: row.id, key: row.key, channel: row.channel, to: row.recipient, text: row.text, data: parse(row.data),
  urgent: Boolean(row.urgent), state: row.state, attempts: row.attempts, createdAt: row.created_at,
  firstTriedAt: row.first_tried_at ?? undefined, endedAt: row.ended_at ?? undefined, nextAt: row.next_at,
  receipt: parse(row.receipt), error: row.error ?? undefined,
}

export class MessageStore {
  constructor(path, { now = Date.now } = {}) {
    this.now = now
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
    const { user_version: found } = this.db.prepare('PRAGMA user_version').get()
    if (found > VERSION) { this.db.close(); throw new Error(`${path} was written by a newer dsh-outbox`) }
    this.db.exec(`CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, recipient TEXT NOT NULL,
        text TEXT NOT NULL, data TEXT, urgent INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, owner TEXT,
        created_at INTEGER NOT NULL, first_tried_at INTEGER, ended_at INTEGER, receipt TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS messages_open ON messages(state,next_at);
      CREATE TABLE IF NOT EXISTS incidents(
        incident TEXT NOT NULL, channel TEXT NOT NULL, recipient TEXT NOT NULL, message_id TEXT NOT NULL,
        PRIMARY KEY(incident,channel,recipient));
      PRAGMA user_version=${VERSION}`)
    this.owner = new Owner(this.db, { now })
    this.recover()
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  /** A message whose process died while sending may have gone out. */
  recover() {
    return this.transaction(() => {
      this.owner.reap()
      return this.db.prepare(`UPDATE messages SET state='unknown',owner=NULL,next_at=0,error='the process stopped while sending'
        WHERE state='sending' AND owner NOT IN (SELECT id FROM owners)`).run().changes
    })
  }

  get(id) { return view(this.db.prepare('SELECT * FROM messages WHERE id=?').get(id)) }
  list({ state, limit = 100 } = {}) {
    return this.db.prepare('SELECT * FROM messages WHERE ? IS NULL OR state=? ORDER BY rowid DESC LIMIT ?').all(state ?? null, state ?? null, limit).map(view)
  }

  /** @returns {{message?: object, duplicate: boolean, suppressed: boolean}} */
  add({ key, channel, to, text, data = null, urgent = false, incident }) {
    return this.transaction(() => {
      const known = view(this.db.prepare('SELECT * FROM messages WHERE key=?').get(key))
      if (known) return { message: known, duplicate: true, suppressed: false }
      const id = randomUUID()
      if (incident) {
        const { changes } = this.db.prepare('INSERT OR IGNORE INTO incidents VALUES(?,?,?,?)').run(incident, channel, to, id)
        if (!changes) return { duplicate: false, suppressed: true }
      }
      this.db.prepare('INSERT INTO messages(id,key,channel,recipient,text,data,urgent,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(id, key, channel, to, text, data && JSON.stringify(data), Number(urgent), this.now())
      return { message: this.get(id), duplicate: false, suppressed: false }
    })
  }

  clearIncident(incident, { channel = null, to = null } = {}) {
    return this.db.prepare('DELETE FROM incidents WHERE incident=? AND (? IS NULL OR channel=?) AND (? IS NULL OR recipient=?)')
      .run(incident, channel, channel, to, to).changes
  }
  clearIncidents(prefix, { channel, to }) {
    return this.db.prepare('DELETE FROM incidents WHERE substr(incident,1,?)=? AND channel=? AND recipient=?').run(prefix.length, prefix, channel, to).changes
  }

  /** Messages to look at now, oldest first. Includes ones still backing off: they hold back later ones. */
  open(state) { return this.db.prepare('SELECT * FROM messages WHERE state=? ORDER BY rowid LIMIT 500').all(state).map(view) }

  /** Mark a message as being sent. False when somebody else already took it. */
  take(id) {
    return this.db.prepare(`UPDATE messages SET state='sending',owner=?,attempts=attempts+1,first_tried_at=COALESCE(first_tried_at,?)
      WHERE id=? AND state='pending'`).run(this.owner.id, this.now(), id).changes === 1
  }
  _end(id, state, { receipt = null, error = null } = {}) {
    this.db.prepare('UPDATE messages SET state=?,receipt=?,error=?,ended_at=?,owner=NULL WHERE id=?')
      .run(state, receipt === null ? null : JSON.stringify(receipt), error, this.now(), id)
    return this.get(id)
  }
  sent(id, receipt) { return this._end(id, 'sent', { receipt: receipt ?? null }) }
  failed(id, error) { return this._end(id, 'failed', { error }) }
  unknown(id, error) {
    this.db.prepare(`UPDATE messages SET state='unknown',owner=NULL,next_at=0,error=? WHERE id=?`).run(error, id)
    return this.get(id)
  }
  retry(id, at, error) {
    this.db.prepare(`UPDATE messages SET state='pending',owner=NULL,next_at=?,error=COALESCE(?,error) WHERE id=?`).run(at, error ?? null, id)
  }
  /** Look at an unknown message again later. */
  later(id, at) { this.db.prepare('UPDATE messages SET next_at=? WHERE id=?').run(at, id) }

  prune(olderThanMs) {
    return this.db.prepare(`DELETE FROM messages WHERE state IN ('sent','failed') AND ended_at<?`).run(this.now() - olderThanMs).changes
  }

  close() { this.owner.close(); this.db.close() }
}
