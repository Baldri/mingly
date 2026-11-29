/**
 * A database that could not be initialised must not be written to.
 *
 * initializeDatabase loads the file, runs the migrations in memory and saves
 * only afterwards (index.ts:82 then :85), so a migration that throws reaches
 * no disk by itself. The handle, however, is assigned BEFORE the migrations
 * (index.ts:67/71) and used to survive the failure -- and src/main/index.ts
 * logs the error and lets the app carry on. The first write afterwards then
 * went dbRun -> scheduleSave -> saveDatabase and persisted the half applied
 * schema over the user's database. That is where the damage came from, not
 * from the missing transaction around the migrations.
 *
 * The failure is injected the way it can really happen: a schema version
 * stamped back below a migration whose table is gone. addColumnIfMissing then
 * finds no column, runs ALTER TABLE against a table that does not exist and
 * throws -- the same shape as any unexpected schema state in the field.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  initializeDatabase,
  closeDatabase,
  getDatabase,
  saveDatabase,
  dbRun
} from '../../src/main/database/index'
import { configureLogger } from '../../src/shared/logger'

/** Below migration 6, which is the first one to touch tracking_events. */
const BEFORE_MIGRATION_6 = 5

describe('eine fehlgeschlagene Datenbank-Initialisierung', () => {
  let tmpDir: string
  let dbFile: string

  beforeAll(() => {
    configureLogger({ level: 'error' })
  })

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mingly-initfail-'))
    dbFile = path.join(tmpDir, 'mingly.db')
  })

  afterEach(() => {
    closeDatabase()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  /** Leaves a file on disk whose next migration run throws. */
  async function writeBrokenDatabase(): Promise<Buffer> {
    await initializeDatabase(tmpDir)
    getDatabase().run('DROP TABLE tracking_events')
    getDatabase().run(
      `UPDATE _meta SET value = '${BEFORE_MIGRATION_6}' WHERE key = 'schema_version'`
    )
    closeDatabase()
    return fs.readFileSync(dbFile)
  }

  it('scheitert ueberhaupt — Kontrolle fuer die drei Tests darunter', async () => {
    await writeBrokenDatabase()
    await expect(initializeDatabase(tmpDir)).rejects.toThrow()
  })

  it('laesst keinen benutzbaren Handle zurueck', async () => {
    await writeBrokenDatabase()
    await expect(initializeDatabase(tmpDir)).rejects.toThrow()

    expect(() => getDatabase()).toThrow(/not initialized/i)
  })

  it('nimmt keine Schreibzugriffe mehr an', async () => {
    await writeBrokenDatabase()
    await expect(initializeDatabase(tmpDir)).rejects.toThrow()

    expect(() => dbRun("INSERT INTO _meta (key, value) VALUES ('probe', '1')")).toThrow()
  })

  it('schreibt nach einem gescheiterten Init ueberhaupt nicht', async () => {
    await writeBrokenDatabase()
    await expect(initializeDatabase(tmpDir)).rejects.toThrow()

    // Comparing the bytes would not decide this. The injected failure throws on
    // the FIRST statement of migration 6, so nothing is applied and the export
    // is byte-identical to the file either way -- a version of this test that
    // compared buffers passed on the broken code. What has to be measured is
    // whether a write happens at all, so the file is removed first.
    fs.rmSync(dbFile)
    saveDatabase()

    expect(fs.existsSync(dbFile), 'saveDatabase() hat die Datei neu geschrieben').toBe(false)
  })
})
