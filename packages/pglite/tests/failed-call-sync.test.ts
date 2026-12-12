import { describe, it, expect } from 'vitest'
import { PGlite, MemoryFS } from '../dist/index.js'

// Follow-up to the transaction sync fix: two cases it left open.

/**
 * Counts `syncToFs()` and `maintain()` calls and keeps a snapshot of PGDATA as
 * of the last sync, as a persistent filesystem like IDBFS would.
 */
class SnapshotFS extends MemoryFS {
  syncCalls = 0
  maintainCalls = 0
  snapshot?: Blob | File

  override async syncToFs() {
    this.syncCalls += 1
    this.snapshot = await this.dumpTar('snapshot', 'none')
  }

  async maintain() {
    this.maintainCalls += 1
  }
}

async function rowsInSnapshot(fs: SnapshotFS, value: number) {
  const reopened = await PGlite.create({ loadDataDir: fs.snapshot })
  try {
    const res = await reopened.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM t WHERE v = $1',
      [value],
    )
    return res.rows[0].n
  } finally {
    await reopened.close()
  }
}

describe('a top level call that fails after it has committed', () => {
  it('exec: the committed row is in the snapshot, and the error is the query error', async () => {
    const fs = new SnapshotFS()
    const db = await PGlite.create({ fs })
    await db.exec('CREATE TABLE t (v int)')
    const before = fs.syncCalls

    await expect(
      db.exec('BEGIN; INSERT INTO t VALUES (42); COMMIT; SELECT 1/0'),
    ).rejects.toThrow(/division by zero/)

    expect(fs.syncCalls - before).toBe(1)
    expect(await rowsInSnapshot(fs, 42)).toBe(1)
    await db.close()
  })

  it('query: a failing parameterised query still syncs once', async () => {
    const fs = new SnapshotFS()
    const db = await PGlite.create({ fs })
    await db.exec('CREATE TABLE t (v int)')
    const before = fs.syncCalls

    await expect(db.query('SELECT $1::int / 0', [1])).rejects.toThrow(
      /division by zero/,
    )

    expect(fs.syncCalls - before).toBe(1)
    await db.close()
  })

  it('a failing statement inside a transaction does not sync; the transaction does once when it ends', async () => {
    const fs = new SnapshotFS()
    const db = await PGlite.create({ fs })
    await db.exec('CREATE TABLE t (v int)')
    let duringFailure = -1
    let before = -1

    await expect(
      db.transaction(async (tx) => {
        before = fs.syncCalls
        await tx.exec('INSERT INTO t VALUES (7)')
        await tx.exec('SELECT 1/0').catch(() => {
          duringFailure = fs.syncCalls
        })
        throw new Error('give up')
      }),
    ).rejects.toThrow('give up')

    expect(duringFailure).toBe(before)
    expect(fs.syncCalls - before).toBe(1)
    expect(await rowsInSnapshot(fs, 7)).toBe(0)
    await db.close()
  })

  it('a sync that fails after a failed query is attempted, and does not replace the query error', async () => {
    class FailingFS extends SnapshotFS {
      fail = false
      attempts = 0
      override async syncToFs() {
        this.attempts += 1
        if (this.fail) throw new Error('disk full')
        await super.syncToFs()
      }
    }
    const fs = new FailingFS()
    const db = await PGlite.create({ fs })
    fs.fail = true
    const before = fs.attempts
    await expect(db.exec('SELECT 1/0')).rejects.toThrow(/division by zero/)
    expect(fs.attempts - before).toBe(1)
    fs.fail = false
    await db.close()
  })
})

describe('filesystem housekeeping between protocol messages', () => {
  it('runs after each statement of a transaction, none of which sync', async () => {
    const fs = new SnapshotFS()
    const db = await PGlite.create({ fs })
    const syncsPerStatement: number[] = []
    const maintainPerStatement: number[] = []

    await db.transaction(async (tx) => {
      for (let i = 0; i < 5; i++) {
        const syncBefore = fs.syncCalls
        const maintainBefore = fs.maintainCalls
        await tx.exec(
          `CREATE TABLE many_${i} (id serial primary key, body text)`,
        )
        syncsPerStatement.push(fs.syncCalls - syncBefore)
        maintainPerStatement.push(fs.maintainCalls - maintainBefore)
      }
    })

    expect(syncsPerStatement).toEqual([0, 0, 0, 0, 0])
    // every statement is followed by housekeeping before the next one starts,
    // which is when a pool of file handles can be refilled
    expect(maintainPerStatement.every((calls) => calls >= 1)).toBe(true)
    await db.close()
  })

  it('is not needed by a filesystem that does not implement it', async () => {
    const db = await PGlite.create({ fs: new MemoryFS() })
    await db.transaction(async (tx) => {
      await tx.exec('CREATE TABLE plain (id int)')
    })
    const res = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM plain',
    )
    expect(res.rows[0].n).toBe(0)
    await db.close()
  })
})
