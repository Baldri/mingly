/**
 * Does a delete actually delete?
 *
 * Against a real sql.js database, because the question is whether SQLite's
 * ON DELETE CASCADE fires, and a mocked db layer cannot answer it. The three
 * model test files mock database/index and assert the SQL text that goes out,
 * which is why none of them could see this.
 *
 * sql.js resets PRAGMA foreign_keys to 0 on every export(), that is on every
 * saveDatabase(). Measured on 2026-11-29 with a standalone probe: 1 before the
 * export, 0 after, and a parent delete then left its child row behind; with
 * the pragma re-asserted, the same delete removed it. Enforcement therefore
 * ended at the first save and all four ON DELETE CASCADE declarations in the
 * schema were inert for the rest of the session.
 *
 * The saveDatabase() calls below are not decoration. They are the condition
 * under which the defect appears, and a version of these tests without them
 * passes on the broken code.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  initializeDatabase,
  closeDatabase,
  saveDatabase,
  dbGet,
  dbRun,
  DEFAULT_TENANT_ID
} from '../../src/main/database/index'
import { ConversationModel } from '../../src/main/database/models/conversation'
import { MessageModel } from '../../src/main/database/models/message'
import { TranscriptionModel } from '../../src/main/database/models/transcription'
import { configureLogger } from '../../src/shared/logger'
import type { MessageAttachment } from '../../src/shared/types'

const droppedImage: MessageAttachment = {
  id: 'att-cascade-1',
  type: 'image',
  mimeType: 'image/png',
  data: 'not-a-real-image',
  filename: 'dropped-by-the-user.png',
  width: 10,
  height: 10,
  originalSize: 100
}

function count(table: string): number {
  const row = dbGet(`SELECT COUNT(*) AS n FROM ${table}`)
  return (row?.n as number) ?? -1
}

function foreignKeysOn(): boolean {
  const row = dbGet('PRAGMA foreign_keys')
  return Number(row?.foreign_keys) === 1
}

describe('deleting a conversation', () => {
  let tmpDir: string

  beforeAll(() => {
    configureLogger({ level: 'error' })
  })

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mingly-cascade-'))
    await initializeDatabase(tmpDir)
  })

  afterEach(() => {
    closeDatabase()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('keeps foreign key enforcement on across a save', () => {
    expect(foreignKeysOn()).toBe(true)
    saveDatabase()
    expect(foreignKeysOn()).toBe(true)
  })

  it('removes the messages and their attachments on the path the IPC handler takes', () => {
    const conversation = ConversationModel.create('Mit Bild', 'anthropic', 'claude')
    MessageModel.create(conversation.id, 'user', 'Schau mal', undefined, [droppedImage])
    saveDatabase()

    expect(count('messages')).toBe(1)
    expect(count('message_attachments')).toBe(1)

    MessageModel.deleteByConversation(conversation.id)
    ConversationModel.delete(conversation.id)

    expect(count('conversations')).toBe(0)
    expect(count('messages')).toBe(0)
    expect(count('message_attachments')).toBe(0)
  })

  it('removes both even when only the conversation row is deleted', () => {
    // The path ServiceLayer.deleteConversation takes: one DELETE, with the
    // schema expected to carry the rest. Nothing calls it today, which is why
    // this pins the guarantee before someone wires the headless server to it.
    const conversation = ConversationModel.create('Nur die Konversation', 'anthropic', 'claude')
    MessageModel.create(conversation.id, 'user', 'Inhalt', undefined, [droppedImage])
    saveDatabase()

    ConversationModel.delete(conversation.id)

    expect(count('messages')).toBe(0)
    expect(count('message_attachments')).toBe(0)
  })
})

/**
 * The third of the four ON DELETE CASCADE declarations in the schema. The
 * fourth, comparison_results -> comparison_sessions, has no delete path in the
 * tree at all: nothing deletes a comparison session, so there is no behaviour
 * to pin and no risk to guard. Measured 2026-11-30 over src/.
 */
describe('deleting a transcription job', () => {
  let tmpDir: string

  beforeAll(() => {
    configureLogger({ level: 'error' })
  })

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mingly-cascade-job-'))
    await initializeDatabase(tmpDir)
  })

  afterEach(() => {
    closeDatabase()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('removes its segments through the schema, not through retention.ts', () => {
    // Deliberately NOT via retention.deleteJob: that function deletes the
    // segments itself, so it would answer green whether or not the cascade
    // works. A bare DELETE on the parent is the only way to ask whether the
    // schema carries the guarantee. Without the pragma re-asserted in
    // saveDatabase() the segment row survives this delete.
    const job = TranscriptionModel.createJob(
      DEFAULT_TENANT_ID,
      'ws-cascade',
      '/tmp/does-not-need-to-exist.wav',
      'target-1'
    )
    TranscriptionModel.saveSegments(job.id, [
      { jobId: job.id, index: 0, startMs: 0, endMs: 500, speaker: 'A', text: 'Guten Tag' }
    ])
    saveDatabase()

    expect(count('transcription_jobs')).toBe(1)
    expect(count('transcription_segments')).toBe(1)

    dbRun('DELETE FROM transcription_jobs WHERE id = ?', [job.id])

    expect(count('transcription_jobs')).toBe(0)
    expect(count('transcription_segments')).toBe(0)
  })
})
