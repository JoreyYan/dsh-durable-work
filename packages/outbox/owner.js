/** Which process owns in-flight rows, and whether it is still alive.
 *
 * Rows left behind by a dead process must be recovered promptly, but rows of a live sibling must not be touched.
 * Every process keeps one heartbeat row; a process counts as dead when its pid is gone, or when its heartbeat
 * stopped (which also covers a reused pid and a machine that went to sleep). */
import { randomUUID } from 'node:crypto'

const STALE_MS = 20_000
const BEAT_MS = 5_000

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

export class Owner {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db, { now = Date.now, pid = process.pid } = {}) {
    this.db = db
    this.now = now
    this.id = `${pid}:${randomUUID()}`
    db.exec('CREATE TABLE IF NOT EXISTS owners(id TEXT PRIMARY KEY,beat INTEGER NOT NULL)')
    this.beat()
    this.timer = setInterval(() => { try { this.beat() } catch { /* a locked file is retried on the next beat */ } }, BEAT_MS)
    this.timer.unref?.()
  }

  beat() {
    this.db.prepare('INSERT INTO owners VALUES(?,?) ON CONFLICT(id) DO UPDATE SET beat=excluded.beat').run(this.id, this.now())
  }

  /** Drop the heartbeat rows of owners that can no longer finish what they started. Afterwards a row whose owner
   * is missing from `owners` is orphaned. */
  reap() {
    for (const { id, beat } of this.db.prepare('SELECT id,beat FROM owners WHERE id<>?').all(this.id)) {
      if (beat < this.now() - STALE_MS || !pidAlive(Number(id.split(':')[0]))) {
        this.db.prepare('DELETE FROM owners WHERE id=?').run(id)
      }
    }
  }

  close() {
    clearInterval(this.timer)
    this.db.prepare('DELETE FROM owners WHERE id=?').run(this.id)
  }
}
