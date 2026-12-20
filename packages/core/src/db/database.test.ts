import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appSettings,
  defaultGatewaySettingsFromEnv,
  gatewaySettingsSchema,
  isBlockedHost,
  openAppDatabase,
} from '../index.ts'
import { createTestResources } from '../test-helpers.ts'
import { parseStringArrayJson } from './json.ts'

const resources = createTestResources()

afterEach(() => {
  resources.cleanup()
})

describe('app database pragmas, indexes, and batch index operations', () => {
  it('applies SQLite performance pragmas and creates all required indexes', () => {
    const { database } = resources.openTestDb('unicourse-db-pragmas-')

    expect(database.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000)
    expect(database.sqlite.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(database.sqlite.pragma('synchronous', { simple: true })).toBe(1)
    expect(database.sqlite.pragma('temp_store', { simple: true })).toBe(2)
    expect(database.sqlite.pragma('cache_size', { simple: true })).toBe(-32000)
    expect(database.sqlite.pragma('foreign_keys', { simple: true })).toBe(1)

    const indexRows = database.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all() as Array<{ name: string }>
    const indexNames = new Set(indexRows.map(r => r.name))

    const expectedIndexes = [
      'idx_sources_course_hash',
      'idx_sources_course_status',
      'idx_nodes_course',
      'idx_nodes_source',
      'idx_nodes_course_parent',
      'idx_node_anchors_course_node',
      'idx_node_anchors_course_type_node',
      'idx_node_anchors_unit',
      'idx_node_anchors_source',
      'idx_node_anchors_node',
      'idx_evidence_source',
      'idx_evidence_course_node',
      'idx_evidence_node',
      'idx_evidence_course_kind',
      'idx_problems_course',
      'idx_problems_source',
      'idx_problems_course_weakness',
      'idx_problems_course_origin',
      'idx_answer_records_course_code',
      'idx_answer_records_source',
      'idx_knowledge_mastery_course_node',
      'idx_knowledge_mastery_node',
      'idx_weakness_ledger_course_resolved',
      'idx_weakness_ledger_course_node_resolved',
      'idx_weakness_ledger_course_updated',
      'idx_weakness_ledger_node',
      'idx_practice_attempts_problem',
      'idx_practice_attempts_course',
      'idx_study_plans_course',
      'idx_study_notes_course',
      'idx_study_notes_node',
      'idx_chat_threads_course',
      'idx_chat_messages_thread',
      'idx_chat_messages_course',
      'idx_fts_unit_map_course',
      'idx_embedding_meta_unit',
      'idx_embedding_meta_course',
    ]
    for (const idxName of expectedIndexes) {
      expect(indexNames.has(idxName)).toBe(true)
    }
    expect(indexNames.has('idx_sources_course')).toBe(false)
  })

  it('batches FTS and vector embedding upserts, preserves cosine distance order, and deletes cleanly', () => {
    const { database } = resources.openTestDb('unicourse-db-batch-')

    database.upsertFtsBatch([
      {
        unitId: 'u-1',
        unitType: 'evidence',
        courseId: 'c-1',
        codeTokens: '8-7',
        segmentedText: '平面 应力 状态',
      },
      {
        unitId: 'u-2',
        unitType: 'problem',
        courseId: 'c-1',
        codeTokens: '8-8',
        segmentedText: '莫尔圆 主应力',
      },
    ])
    expect(database.searchFts('c-1', '"莫尔圆"', 5).map(h => h.unitId)).toEqual(['u-2'])

    database.upsertEmbeddingsBatch([
      {
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        unitId: 'u-1',
        unitType: 'evidence',
        vector: [0, 1, 0, 0],
      },
      {
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        unitId: 'u-2',
        unitType: 'problem',
        vector: [1, 0, 0, 0],
      },
      {
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        unitId: 'u-3',
        unitType: 'node',
        vector: [0.8, 0.6, 0, 0],
      },
    ])

    // Overwrite an existing embedding to verify replacement does not leave stale vectors
    database.upsertEmbeddingsBatch([
      {
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        unitId: 'u-1',
        unitType: 'evidence',
        vector: [0.6, 0.8, 0, 0],
      },
    ])

    const vecHits = database.searchEmbeddings({
      courseId: 'c-1',
      channel: 'text',
      modelName: 'm1',
      queryVector: [1, 0, 0, 0],
      limit: 3,
    })
    expect(vecHits.map(h => h.unitId)).toEqual(['u-2', 'u-3', 'u-1'])
    expect(vecHits[0]!.distance).toBeLessThan(vecHits[1]!.distance)
    expect(vecHits[1]!.distance).toBeLessThan(vecHits[2]!.distance)

    database.deleteFtsByUnitIds(['u-2'])
    expect(database.searchFts('c-1', '"莫尔圆"', 5)).toEqual([])

    database.deleteEmbeddingsByUnitIds(['u-2'])
    expect(
      database
        .searchEmbeddings({
          courseId: 'c-1',
          channel: 'text',
          modelName: 'm1',
          queryVector: [1, 0, 0, 0],
          limit: 5,
        })
        .map(h => h.unitId),
    ).toEqual(['u-3', 'u-1'])

    database.deleteCourseIndexData('c-1')
    expect(database.searchFts('c-1', '"平面"', 5)).toEqual([])
    expect(
      database.searchEmbeddings({
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        queryVector: [1, 0, 0, 0],
        limit: 5,
      }),
    ).toEqual([])
  })

  it('backfills chatModel from reasoningModel for legacy app_settings rows and persists independent chatModel', () => {
    const { database } = resources.openTestDb('unicourse-settings-')
    const defaults = defaultGatewaySettingsFromEnv()

    database.db
      .insert(appSettings)
      .values({
        key: 'gateway',
        value: JSON.stringify({
          baseUrl: defaults.baseUrl,
          apiKey: defaults.apiKey,
          ingestModel: defaults.ingestModel,
          reasoningModel: 'custom/reasoning-model',
          embeddingModel: defaults.embeddingModel,
        }),
      })
      .run()

    const backfilled = database.getGatewaySettings()
    expect(backfilled.reasoningModel).toBe('custom/reasoning-model')
    expect(backfilled.chatModel).toBe('custom/reasoning-model')

    database.saveGatewaySettings({
      ...backfilled,
      chatModel: 'custom/chat-model',
    })

    const updated = database.getGatewaySettings()
    expect(updated.reasoningModel).toBe('custom/reasoning-model')
    expect(updated.chatModel).toBe('custom/chat-model')

    database.sqlite.prepare("UPDATE app_settings SET value = '{invalid json' WHERE key = 'gateway'").run()
    expect(database.getGatewaySettings()).toEqual(defaults)
  })

  it('enforces directory confinement on ensureSubdir and backfills fts_unit_map for existing databases', () => {
    const { dir, database } = resources.openTestDb('unicourse-db-sec-')
    const outsideDir = resources.makeTempDir('unicourse-outside-')
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret')

    expect(() => database.ensureSubdir('../outside')).toThrow(/escapes root/i)
    mkdirSync(path.join(dir, 'renders'), { recursive: true })
    symlinkSync(outsideDir, path.join(dir, 'renders', 'escape'))
    expect(() => database.ensureSubdir('renders/escape')).toThrow(/escapes root/i)

    expect(database.searchFts('c-1', 'test\0query', 5)).toEqual([])
    expect(database.searchFts('c-1', '"test"', 0)).toEqual([])

    database.upsertEmbeddingsBatch([
      {
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        unitId: 'u-bad',
        unitType: 'evidence',
        vector: [1, Number.NaN, 0, 0],
      },
    ])
    expect(
      database.searchEmbeddings({
        courseId: 'c-1',
        channel: 'text',
        modelName: 'm1',
        queryVector: [1, Number.POSITIVE_INFINITY, 0, 0],
        limit: 5,
      }),
    ).toEqual([])

    // Simulate a legacy DB that has rows in fts_index without fts_unit_map entries
    database.sqlite
      .prepare(
        'INSERT INTO fts_index(unit_id, unit_type, course_id, code_tokens, segmented_text) VALUES (?, ?, ?, ?, ?)',
      )
      .run('legacy-u1', 'evidence', 'c-legacy', '1-1', '经典 力学')
    database.sqlite.prepare('DELETE FROM fts_unit_map').run()
    database.close()

    const reopened = openAppDatabase(dir)
    try {
      expect(reopened.searchFts('c-legacy', '"经典"', 5).map(h => h.unitId)).toEqual(['legacy-u1'])
      reopened.deleteFtsByUnitIds(['legacy-u1'])
      expect(reopened.searchFts('c-legacy', '"经典"', 5)).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('rejects unsafe gateway baseUrl schemes, credentials, query strings, and header control characters', () => {
    const valid = defaultGatewaySettingsFromEnv()
    expect(gatewaySettingsSchema.safeParse(valid).success).toBe(true)
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'file:///etc/passwd' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'ftp://127.0.0.1:21/v1' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'http://user:pass@127.0.0.1:3425/v1' }).success).toBe(
      false,
    )
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'http://127.0.0.1:3425/v1?token=1' }).success).toBe(
      false,
    )
    expect(gatewaySettingsSchema.safeParse({ ...valid, apiKey: 'key\r\nX-Injected: 1' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, apiKey: 'key\u0085injected' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, reasoningModel: 'model\nbad' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'http://169.254.169.254/v1' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'http://[::ffff:a9fe:a9fe]/v1' }).success).toBe(false)
    expect(gatewaySettingsSchema.safeParse({ ...valid, baseUrl: 'http://metadata.google.internal./v1' }).success).toBe(
      false,
    )
  })

  it('blocks SSRF metadata and link-local addresses across IPv4, IPv6 encodings, and trailing dots', () => {
    const blockedEverywhere = [
      '',
      '169.254.169.254',
      '0.0.0.0',
      '224.0.0.1',
      '[::]',
      '[fe80::1]',
      '[fe80::1%en0]',
      '[ff02::1]',
      '[fd00:ec2::254]',
      '[::ffff:a9fe:a9fe]',
      '[::169.254.169.254]',
      '[64:ff9b::169.254.169.254]',
      '64:ff9b:1:a::a9fe:a9fe',
      '[64:ff9b:1:a::808:808]',
      '[2002:a9fe:a9fe::1]',
      '[2001:0::5601:5601]',
      'metadata.google.internal',
      'metadata.google.internal.',
      'sub.metadata.google.internal',
      'metadata.goog.',
    ]
    for (const host of blockedEverywhere) {
      expect(isBlockedHost(host, { allowPrivateNetwork: true })).toBe(true)
      expect(isBlockedHost(host)).toBe(true)
    }

    const privateOnlyHosts = [
      '127.0.0.1',
      'localhost',
      'api.localhost.',
      '[::1]',
      '[::ffff:7f00:1]',
      '192.168.1.5',
      '[fc00::1]',
    ]
    for (const host of privateOnlyHosts) {
      expect(isBlockedHost(host)).toBe(true)
      expect(isBlockedHost(host, { allowPrivateNetwork: true })).toBe(false)
    }

    expect(isBlockedHost('8.8.8.8')).toBe(false)
    expect(isBlockedHost('api.example.com')).toBe(false)
  })

  it('compacts mixed JSON string arrays, isolates cached settings mutations, and chunks large deletes', () => {
    expect(parseStringArrayJson('["a", 1, null, "b", true, "c"]')).toEqual(['a', 'b', 'c'])
    expect(parseStringArrayJson('{}')).toEqual([])

    const { database } = resources.openTestDb('unicourse-db-wave2-')
    const custom = { ...defaultGatewaySettingsFromEnv(), reasoningModel: 'custom/r1' }
    database.saveGatewaySettings(custom)

    const copy = database.getGatewaySettings()
    copy.reasoningModel = 'mutated-by-caller'
    expect(database.getGatewaySettings().reasoningModel).toBe('custom/r1')

    const updatedJson = JSON.stringify({ ...custom, reasoningModel: 'custom/r2' })
    database.sqlite.prepare("UPDATE app_settings SET value = ? WHERE key = 'gateway'").run(updatedJson)
    expect(database.getGatewaySettings().reasoningModel).toBe('custom/r2')

    const ftsBatch = Array.from({ length: 265 }, (_, i) => ({
      unitId: `u-${i}`,
      unitType: 'evidence' as const,
      courseId: 'c-chunk',
      codeTokens: `c-${i}`,
      segmentedText: `chunktoken${i}`,
    }))
    database.upsertFtsBatch(ftsBatch)
    database.upsertEmbeddingsBatch(
      ftsBatch.map(entry => ({
        courseId: 'c-chunk',
        channel: 'text' as const,
        modelName: 'm-chunk',
        unitId: entry.unitId,
        unitType: entry.unitType,
        vector: [1, 0, 0, 0],
      })),
    )

    const allIds = ftsBatch.map(entry => entry.unitId)
    database.deleteFtsByUnitIds(allIds)
    database.deleteEmbeddingsByUnitIds(allIds)

    expect(database.searchFts('c-chunk', '"chunktoken260"', 5)).toEqual([])
    expect(
      database.searchEmbeddings({
        courseId: 'c-chunk',
        channel: 'text',
        modelName: 'm-chunk',
        queryVector: [1, 0, 0, 0],
        limit: 5,
      }),
    ).toEqual([])
  })

  it('drops legacy idx_sources_course, migrates study_notes columns with backfill, and keeps triggers synced', () => {
    const dir = resources.makeTempDir('unicourse-db-w4-migrate-')
    const legacySqlite = new Database(path.join(dir, 'unicourse.db'))
    legacySqlite.exec(`
      CREATE TABLE courses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        term TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        original_filename TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        asset_rel_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        page_count INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        pua_warning INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        progress_message TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_sources_course ON sources(course_id);
      CREATE TABLE course_nodes (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        source_id TEXT REFERENCES sources(id) ON DELETE CASCADE,
        parent_id TEXT,
        order_index INTEGER NOT NULL DEFAULT 0,
        level INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        key_formulas_json TEXT NOT NULL DEFAULT '[]',
        prerequisites_json TEXT NOT NULL DEFAULT '[]',
        page_start INTEGER,
        page_end INTEGER,
        time_start_sec REAL,
        time_end_sec REAL
      );
      CREATE TABLE study_notes (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        node_id TEXT REFERENCES course_nodes(id) ON DELETE SET NULL,
        scope_node_ids_json TEXT NOT NULL DEFAULT '[]',
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        subtitle TEXT NOT NULL DEFAULT '',
        modules_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO courses (id, name, created_at) VALUES ('c1', '高等数学', '2026-01-01T00:00:00.000Z');
      INSERT INTO study_notes (id, course_id, mode, title, modules_json, created_at, updated_at)
        VALUES ('n-arr', 'c1', 'review', '旧笔记', '[{"id":"m1"},{"id":"m2"}]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO study_notes (id, course_id, mode, title, modules_json, created_at, updated_at)
        VALUES ('n-bad', 'c1', 'review', '异常笔记', '{bad-json', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `)
    legacySqlite.close()

    const migrated = openAppDatabase(dir)
    try {
      const legacyIdx = migrated.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sources_course'")
        .get()
      expect(legacyIdx).toBeUndefined()

      const selectNote = migrated.sqlite.prepare(
        'SELECT module_count AS moduleCount, pdf_validator AS pdfValidator, pdf_validator_course_name AS pdfValidatorCourseName FROM study_notes WHERE id = ?',
      )
      expect(selectNote.get('n-arr')).toEqual({ moduleCount: 2, pdfValidator: '', pdfValidatorCourseName: '' })
      expect(selectNote.get('n-bad')).toEqual({ moduleCount: 0, pdfValidator: '', pdfValidatorCourseName: '' })

      // Direct SQL insert omitting module_count still stays synced via AFTER INSERT trigger
      migrated.sqlite
        .prepare(
          'INSERT INTO study_notes (id, course_id, mode, title, modules_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'n-ins',
          'c1',
          'preview',
          '直插笔记',
          '[{"id":"a"},{"id":"b"},{"id":"c"}]',
          '2026-01-02T00:00:00.000Z',
          '2026-01-02T00:00:00.000Z',
        )
      expect(selectNote.get('n-ins')).toEqual({ moduleCount: 3, pdfValidator: '', pdfValidatorCourseName: '' })

      migrated.sqlite
        .prepare('UPDATE study_notes SET pdf_validator = ?, pdf_validator_course_name = ? WHERE id = ?')
        .run('etag-1', '高等数学', 'n-arr')
      expect(selectNote.get('n-arr')).toEqual({
        moduleCount: 2,
        pdfValidator: 'etag-1',
        pdfValidatorCourseName: '高等数学',
      })

      migrated.sqlite.prepare('UPDATE study_notes SET title = ? WHERE id = ?').run('旧笔记 v2', 'n-arr')
      expect(selectNote.get('n-arr')).toEqual({ moduleCount: 2, pdfValidator: '', pdfValidatorCourseName: '' })

      migrated.sqlite
        .prepare('UPDATE study_notes SET pdf_validator = ?, pdf_validator_course_name = ? WHERE id = ?')
        .run('etag-2', '高等数学', 'n-arr')
      migrated.sqlite.prepare('UPDATE study_notes SET modules_json = ? WHERE id = ?').run('[{"id":"only"}]', 'n-arr')
      expect(selectNote.get('n-arr')).toEqual({ moduleCount: 1, pdfValidator: '', pdfValidatorCourseName: '' })

      migrated.sqlite.prepare('UPDATE study_notes SET modules_json = ? WHERE id = ?').run('{}', 'n-arr')
      expect(selectNote.get('n-arr')).toEqual({ moduleCount: 0, pdfValidator: '', pdfValidatorCourseName: '' })
    } finally {
      migrated.close()
    }
  })

  it('includes chat_messages.wire_messages_json on fresh DBs and migrates legacy chat_messages tables', () => {
    const { database: fresh } = resources.openTestDb('unicourse-db-chat-fresh-')
    const freshCols = fresh.sqlite.prepare('PRAGMA table_info(chat_messages)').all() as Array<{
      name: string
      dflt_value: string | null
      notnull: number
    }>
    expect(freshCols.find(c => c.name === 'wire_messages_json')).toMatchObject({
      name: 'wire_messages_json',
      notnull: 1,
      dflt_value: "'[]'",
    })

    const legacyDir = resources.makeTempDir('unicourse-db-chat-legacy-')
    const legacySqlite = new Database(path.join(legacyDir, 'unicourse.db'))
    legacySqlite.exec(`
      CREATE TABLE courses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        term TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE chat_threads (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content_markdown TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        trace_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      INSERT INTO courses (id, name, created_at) VALUES ('c1', '材料力学', '2026-01-01T00:00:00.000Z');
      INSERT INTO chat_threads (id, course_id, title, created_at, updated_at)
        VALUES ('t1', 'c1', '旧对话', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO chat_messages (id, thread_id, course_id, role, content_markdown, created_at)
        VALUES ('m1', 't1', 'c1', 'user', '什么是应力', '2026-01-01T00:00:00.000Z');
    `)
    legacySqlite.close()

    const migrated = openAppDatabase(legacyDir)
    try {
      const row = migrated.sqlite
        .prepare(
          'SELECT content_markdown AS contentMarkdown, wire_messages_json AS wireMessagesJson FROM chat_messages WHERE id = ?',
        )
        .get('m1')
      expect(row).toEqual({ contentMarkdown: '什么是应力', wireMessagesJson: '[]' })
    } finally {
      migrated.close()
    }
  })
})
