import type { GatewaySettings } from '../config/settings.ts'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type { z } from 'zod'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { resolveSafeChildPath } from '../config/paths.ts'
import { defaultGatewaySettingsFromEnv, gatewaySettingsSchema, hasText } from '../config/settings.ts'
import * as schema from './schema.ts'

export type VectorChannel = 'text' | 'visual'
export type IndexedUnitType = 'evidence' | 'problem' | 'node'

export interface FtsSearchHit {
  unitId: string
  unitType: IndexedUnitType
  bm25Score: number
}

export interface VecSearchHit {
  unitId: string
  unitType: IndexedUnitType
  distance: number
}

export interface FtsUpsertEntry {
  unitId: string
  unitType: IndexedUnitType
  courseId: string
  codeTokens: string
  segmentedText: string
}

export interface EmbeddingUpsertEntry {
  courseId: string
  channel: VectorChannel
  modelName: string
  unitId: string
  unitType: IndexedUnitType
  vector: number[]
}

export interface AppDatabase {
  sqlite: Database.Database
  db: BetterSQLite3Database<typeof schema>
  dataDir: string
  ensureSubdir: (subdir: string) => string
  getGatewaySettings: () => GatewaySettings
  saveGatewaySettings: (settings: z.input<typeof gatewaySettingsSchema>) => GatewaySettings
  upsertFts: (entry: FtsUpsertEntry) => void
  upsertFtsBatch: (entries: readonly FtsUpsertEntry[]) => void
  deleteFtsByUnitIds: (unitIds: string[]) => void
  searchFts: (courseId: string, queryExpr: string, limit: number) => FtsSearchHit[]
  upsertEmbedding: (entry: EmbeddingUpsertEntry) => void
  upsertEmbeddingsBatch: (entries: readonly EmbeddingUpsertEntry[]) => void
  deleteEmbeddingsByUnitIds: (unitIds: string[]) => void
  deleteCourseIndexData: (courseId: string) => void
  searchEmbeddings: (params: {
    courseId: string
    channel: VectorChannel
    modelName: string
    queryVector: number[]
    limit: number
  }) => VecSearchHit[]
  close: () => void
}

const initSql = `
CREATE TABLE IF NOT EXISTS courses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  term TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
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

CREATE TABLE IF NOT EXISTS course_nodes (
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

CREATE TABLE IF NOT EXISTS node_anchors (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES course_nodes(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  unit_type TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  relation TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence_units (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES course_nodes(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  page_number INTEGER,
  time_start_sec REAL,
  time_end_sec REAL,
  markdown_text TEXT NOT NULL DEFAULT '',
  visual_description TEXT NOT NULL DEFAULT '',
  raw_native_text TEXT NOT NULL DEFAULT '',
  has_pua_chars INTEGER NOT NULL DEFAULT 0,
  image_rel_path TEXT,
  generator_model TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS problems (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES sources(id) ON DELETE CASCADE,
  node_ids_json TEXT NOT NULL DEFAULT '[]',
  origin TEXT NOT NULL,
  problem_code TEXT NOT NULL,
  stem_markdown TEXT NOT NULL,
  visual_description TEXT NOT NULL DEFAULT '',
  crop_image_rel_path TEXT,
  page_number INTEGER,
  bbox_json TEXT,
  answer_markdown TEXT NOT NULL DEFAULT '',
  solution_markdown TEXT NOT NULL DEFAULT '',
  verification_code TEXT NOT NULL DEFAULT '',
  target_weakness_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS answer_records (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  problem_code TEXT NOT NULL,
  normalized_code TEXT NOT NULL,
  answer_markdown TEXT NOT NULL,
  is_marked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS knowledge_mastery (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES course_nodes(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'unseen',
  accuracy_score REAL NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weakness_ledger (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES course_nodes(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  error_pattern TEXT NOT NULL,
  severity INTEGER NOT NULL DEFAULT 2,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  resolved_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS practice_attempts (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  problem_id TEXT NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  user_answer_text TEXT NOT NULL DEFAULT '',
  user_answer_image_rel_path TEXT,
  verdict TEXT NOT NULL,
  feedback_markdown TEXT NOT NULL,
  detected_weakness_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS study_plans (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  mode TEXT NOT NULL,
  title TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS study_notes (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES course_nodes(id) ON DELETE SET NULL,
  scope_node_ids_json TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  modules_json TEXT NOT NULL DEFAULT '[]',
  module_count INTEGER NOT NULL DEFAULT 0,
  pdf_validator TEXT NOT NULL DEFAULT '',
  pdf_validator_course_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_threads (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content_markdown TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  trace_json TEXT NOT NULL DEFAULT '[]',
  wire_messages_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_index USING fts5(
  unit_id UNINDEXED,
  unit_type UNINDEXED,
  course_id UNINDEXED,
  code_tokens,
  segmented_text,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS fts_unit_map (
  unit_id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  fts_rowid INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS embedding_meta (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  unit_type TEXT NOT NULL,
  channel TEXT NOT NULL,
  course_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  UNIQUE(table_name, unit_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_sources_course_hash ON sources(course_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_sources_course_status ON sources(course_id, status);
CREATE INDEX IF NOT EXISTS idx_nodes_course ON course_nodes(course_id, order_index);
CREATE INDEX IF NOT EXISTS idx_nodes_source ON course_nodes(source_id);
CREATE INDEX IF NOT EXISTS idx_nodes_course_parent ON course_nodes(course_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_node_anchors_course_node ON node_anchors(course_id, node_id);
CREATE INDEX IF NOT EXISTS idx_node_anchors_unit ON node_anchors(unit_type, unit_id);
CREATE INDEX IF NOT EXISTS idx_node_anchors_source ON node_anchors(source_id);
CREATE INDEX IF NOT EXISTS idx_node_anchors_node ON node_anchors(node_id);
CREATE INDEX IF NOT EXISTS idx_node_anchors_course_type_node ON node_anchors(course_id, unit_type, node_id);
CREATE INDEX IF NOT EXISTS idx_evidence_source ON evidence_units(source_id, page_number);
CREATE INDEX IF NOT EXISTS idx_evidence_course_node ON evidence_units(course_id, node_id);
CREATE INDEX IF NOT EXISTS idx_evidence_node ON evidence_units(node_id);
CREATE INDEX IF NOT EXISTS idx_evidence_course_kind ON evidence_units(course_id, kind);
CREATE INDEX IF NOT EXISTS idx_problems_course ON problems(course_id, problem_code);
CREATE INDEX IF NOT EXISTS idx_problems_source ON problems(source_id);
CREATE INDEX IF NOT EXISTS idx_problems_course_weakness ON problems(course_id, target_weakness_id);
CREATE INDEX IF NOT EXISTS idx_problems_course_origin ON problems(course_id, origin);
CREATE INDEX IF NOT EXISTS idx_answer_records_course_code ON answer_records(course_id, normalized_code);
CREATE INDEX IF NOT EXISTS idx_answer_records_source ON answer_records(source_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_mastery_course_node ON knowledge_mastery(course_id, node_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_mastery_node ON knowledge_mastery(node_id);
CREATE INDEX IF NOT EXISTS idx_weakness_ledger_course_resolved ON weakness_ledger(course_id, resolved_at);
CREATE INDEX IF NOT EXISTS idx_weakness_ledger_node ON weakness_ledger(node_id);
CREATE INDEX IF NOT EXISTS idx_weakness_ledger_course_node_resolved ON weakness_ledger(course_id, node_id, resolved_at);
CREATE INDEX IF NOT EXISTS idx_weakness_ledger_course_updated ON weakness_ledger(course_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_practice_attempts_problem ON practice_attempts(problem_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_practice_attempts_course ON practice_attempts(course_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_study_plans_course ON study_plans(course_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_study_notes_course ON study_notes(course_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_study_notes_node ON study_notes(node_id);
CREATE INDEX IF NOT EXISTS idx_chat_threads_course ON chat_threads(course_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages(thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_course ON chat_messages(course_id);
CREATE INDEX IF NOT EXISTS idx_fts_unit_map_course ON fts_unit_map(course_id);
CREATE INDEX IF NOT EXISTS idx_embedding_meta_unit ON embedding_meta(unit_id);
CREATE INDEX IF NOT EXISTS idx_embedding_meta_course ON embedding_meta(course_id);
`

const vecTableNamePattern = /^vec_(?:text|visual)_[0-9a-f]{12}$/
const maxVecDimension = 65_536
const maxSearchLimit = 10_000
const maxFtsQueryLength = 16_384
const maxMetaInChunkSize = 250
const maxRemainderInCache = 63
const maxVecStatementCache = 64

function assertValidVecTableName(tableName: string): void {
  if (!vecTableNamePattern.test(tableName)) {
    throw new Error(`Invalid vector table identifier: ${tableName}`)
  }
}

function isValidVector(vector: readonly number[]): boolean {
  return vector.length > 0 && vector.length <= maxVecDimension && vector.every(Number.isFinite)
}

function normalizeSearchLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) {
    return 0
  }
  return Math.min(Math.trunc(limit), maxSearchLimit)
}

function vecTableName(courseId: string, channel: VectorChannel, modelName: string, dimension: number): string {
  const hash = createHash('sha256')
    .update(`${courseId}\0${channel}\0${modelName}\0${dimension}`)
    .digest('hex')
    .slice(0, 12)
  return `vec_${channel}_${hash}`
}

const gatewaySettingKey = 'gateway'

export function openAppDatabase(dataDir: string, dbPathOverride?: string): AppDatabase {
  mkdirSync(dataDir, { recursive: true })
  const dbPath = dbPathOverride ?? path.join(dataDir, 'unicourse.db')
  const sqlite = new Database(dbPath)
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('synchronous = NORMAL')
  sqlite.pragma('temp_store = MEMORY')
  sqlite.pragma('cache_size = -32000')
  sqlite.pragma('foreign_keys = ON')
  sqliteVec.load(sqlite)
  sqlite.exec(initSql)
  sqlite.exec('DROP INDEX IF EXISTS idx_sources_course')

  const moduleCountExpr =
    "CASE WHEN json_valid(modules_json) AND json_type(modules_json) = 'array' THEN json_array_length(modules_json) ELSE 0 END"
  const newModuleCountExpr =
    "CASE WHEN json_valid(NEW.modules_json) AND json_type(NEW.modules_json) = 'array' THEN json_array_length(NEW.modules_json) ELSE 0 END"

  sqlite
    .transaction(() => {
      const studyNoteColumns = new Set(
        (sqlite.prepare('PRAGMA table_info(study_notes)').all() as Array<{ name: string }>).map(col => col.name),
      )
      let addedModuleCount = false
      if (!studyNoteColumns.has('module_count')) {
        sqlite.exec('ALTER TABLE study_notes ADD COLUMN module_count INTEGER NOT NULL DEFAULT 0')
        addedModuleCount = true
      }
      if (!studyNoteColumns.has('pdf_validator')) {
        sqlite.exec("ALTER TABLE study_notes ADD COLUMN pdf_validator TEXT NOT NULL DEFAULT ''")
      }
      if (!studyNoteColumns.has('pdf_validator_course_name')) {
        sqlite.exec("ALTER TABLE study_notes ADD COLUMN pdf_validator_course_name TEXT NOT NULL DEFAULT ''")
      }
      if (addedModuleCount) {
        sqlite.exec(`UPDATE study_notes SET module_count = ${moduleCountExpr}`)
      }
      const chatMessageColumns = new Set(
        (sqlite.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>).map(col => col.name),
      )
      if (!chatMessageColumns.has('wire_messages_json')) {
        sqlite.exec("ALTER TABLE chat_messages ADD COLUMN wire_messages_json TEXT NOT NULL DEFAULT '[]'")
      }
      sqlite.exec(`
CREATE TRIGGER IF NOT EXISTS trg_study_notes_module_count_ai
AFTER INSERT ON study_notes
WHEN NEW.module_count != (${newModuleCountExpr})
BEGIN
  UPDATE study_notes SET module_count = ${newModuleCountExpr} WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_study_notes_module_count_au
AFTER UPDATE OF modules_json ON study_notes
WHEN NEW.module_count != (${newModuleCountExpr})
BEGIN
  UPDATE study_notes SET module_count = ${newModuleCountExpr} WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_study_notes_pdf_validator_au
AFTER UPDATE OF updated_at, mode, title, subtitle, modules_json ON study_notes
WHEN NEW.pdf_validator != '' OR NEW.pdf_validator_course_name != ''
BEGIN
  UPDATE study_notes SET pdf_validator = '', pdf_validator_course_name = '' WHERE id = NEW.id;
END;
`)
    })
    .immediate()

  const ftsCount = (sqlite.prepare('SELECT COUNT(*) AS count FROM fts_index').get() as { count: number }).count
  const mapCount = (sqlite.prepare('SELECT COUNT(*) AS count FROM fts_unit_map').get() as { count: number }).count
  if (ftsCount !== mapCount) {
    sqlite.transaction(() => {
      sqlite.exec('DELETE FROM fts_unit_map')
      sqlite.exec(
        'INSERT OR REPLACE INTO fts_unit_map(unit_id, course_id, fts_rowid) SELECT unit_id, course_id, rowid FROM fts_index ORDER BY rowid ASC',
      )
      const populatedCount = (sqlite.prepare('SELECT COUNT(*) AS count FROM fts_unit_map').get() as { count: number })
        .count
      if (populatedCount !== ftsCount) {
        sqlite.exec('DELETE FROM fts_index WHERE rowid NOT IN (SELECT fts_rowid FROM fts_unit_map)')
      }
    })()
  }

  const db = drizzle(sqlite, { schema })
  const createdVecTables = new Set<string>()

  const existingTableNames = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vec_%'")
    .all() as Array<{ name: string }>
  for (const row of existingTableNames) {
    if (vecTableNamePattern.test(row.name)) {
      createdVecTables.add(row.name)
    }
  }

  function ensureSubdir(subdir: string): string {
    const dir = resolveSafeChildPath(dataDir, subdir)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  function ensureVecTable(courseId: string, channel: VectorChannel, modelName: string, dimension: number): string {
    if (!Number.isInteger(dimension) || dimension < 1 || dimension > maxVecDimension) {
      throw new Error(`Invalid vector dimension: ${dimension}`)
    }
    const tableName = vecTableName(courseId, channel, modelName, dimension)
    assertValidVecTableName(tableName)
    if (!createdVecTables.has(tableName)) {
      sqlite.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS "${tableName}" USING vec0(embedding float[${dimension}] distance_metric=cosine)`,
      )
      createdVecTables.add(tableName)
    }
    return tableName
  }

  const selectSettingStmt = sqlite.prepare('SELECT value FROM app_settings WHERE key = ?')
  const upsertSettingStmt = sqlite.prepare(
    'INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  let cachedSettingsRaw: string | undefined
  let cachedSettingsValue: GatewaySettings | undefined

  const selectFtsMapByUnitStmt = sqlite.prepare('SELECT fts_rowid AS ftsRowid FROM fts_unit_map WHERE unit_id = ?')
  const selectFtsMapByCourseStmt = sqlite.prepare('SELECT fts_rowid AS ftsRowid FROM fts_unit_map WHERE course_id = ?')
  const upsertFtsMapStmt = sqlite.prepare(
    'INSERT OR REPLACE INTO fts_unit_map(unit_id, course_id, fts_rowid) VALUES (?, ?, ?)',
  )
  const deleteFtsMapByUnitStmt = sqlite.prepare('DELETE FROM fts_unit_map WHERE unit_id = ?')
  const deleteFtsMapByCourseStmt = sqlite.prepare('DELETE FROM fts_unit_map WHERE course_id = ?')
  const deleteFtsByRowIdStmt = sqlite.prepare('DELETE FROM fts_index WHERE rowid = ?')
  const insertFtsStmt = sqlite.prepare(
    'INSERT INTO fts_index(unit_id, unit_type, course_id, code_tokens, segmented_text) VALUES (?, ?, ?, ?, ?)',
  )
  const searchFtsStmt = sqlite.prepare(
    'SELECT unit_id AS unitId, unit_type AS unitType, bm25(fts_index) AS bm25Score FROM fts_index WHERE fts_index MATCH ? AND course_id = ? ORDER BY bm25Score ASC LIMIT ?',
  )

  const selectMetaByUnitStmt = sqlite.prepare(
    'SELECT id, table_name AS tableName FROM embedding_meta WHERE table_name = ? AND unit_id = ? AND channel = ?',
  )
  const selectAllMetaByUnitStmt = sqlite.prepare(
    'SELECT id, table_name AS tableName FROM embedding_meta WHERE unit_id = ?',
  )
  const deleteMetaByIdStmt = sqlite.prepare('DELETE FROM embedding_meta WHERE id = ?')
  const insertMetaStmt = sqlite.prepare(
    'INSERT INTO embedding_meta(table_name, unit_id, unit_type, channel, course_id, model_key) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const selectMetaByCourseStmt = sqlite.prepare(
    'SELECT id, table_name AS tableName FROM embedding_meta WHERE course_id = ?',
  )

  function prepareVecStatements(tableName: string) {
    assertValidVecTableName(tableName)
    return {
      count: sqlite.prepare(`SELECT COUNT(*) AS count FROM (SELECT rowid FROM "${tableName}" LIMIT ?)`),
      match: sqlite.prepare(
        `SELECT rowid, distance FROM "${tableName}" WHERE embedding MATCH ? AND k = ? ORDER BY distance ASC`,
      ),
      insert: sqlite.prepare(`INSERT INTO "${tableName}"(rowid, embedding) VALUES (?, ?)`),
      deleteByRowId: sqlite.prepare(`DELETE FROM "${tableName}" WHERE rowid = ?`),
    }
  }

  const vecStatementsByTable = new Map<string, ReturnType<typeof prepareVecStatements>>()
  const fullMetaPlaceholders = Array.from<string>({ length: maxMetaInChunkSize }).fill('?').join(', ')
  const fullMetaChunkStmt = sqlite.prepare<number[], { id: number; unitId: string; unitType: IndexedUnitType }>(
    `SELECT id, unit_id AS unitId, unit_type AS unitType FROM embedding_meta WHERE id IN (${fullMetaPlaceholders})`,
  )
  const remainderMetaInStmts = new Map<
    number,
    Database.Statement<number[], { id: number; unitId: string; unitType: IndexedUnitType }>
  >()

  function getVecStatements(tableName: string) {
    assertValidVecTableName(tableName)
    let stmts = vecStatementsByTable.get(tableName)
    if (stmts) {
      vecStatementsByTable.delete(tableName)
      vecStatementsByTable.set(tableName, stmts)
      return stmts
    }
    stmts = prepareVecStatements(tableName)
    if (vecStatementsByTable.size >= maxVecStatementCache) {
      const oldestKey = vecStatementsByTable.keys().next().value
      if (oldestKey !== undefined) {
        vecStatementsByTable.delete(oldestKey)
      }
    }
    vecStatementsByTable.set(tableName, stmts)
    return stmts
  }

  function getLookupMetaInStmt(count: number) {
    if (count === maxMetaInChunkSize) {
      return fullMetaChunkStmt
    }
    let stmt = remainderMetaInStmts.get(count)
    if (stmt) {
      remainderMetaInStmts.delete(count)
      remainderMetaInStmts.set(count, stmt)
      return stmt
    }
    const placeholders = Array.from<string>({ length: count }).fill('?').join(', ')
    stmt = sqlite.prepare<number[], { id: number; unitId: string; unitType: IndexedUnitType }>(
      `SELECT id, unit_id AS unitId, unit_type AS unitType FROM embedding_meta WHERE id IN (${placeholders})`,
    )
    if (remainderMetaInStmts.size >= maxRemainderInCache) {
      const oldestSize = remainderMetaInStmts.keys().next().value
      if (oldestSize !== undefined) {
        remainderMetaInStmts.delete(oldestSize)
      }
    }
    remainderMetaInStmts.set(count, stmt)
    return stmt
  }

  function fetchEmbeddingMetaMap(
    matches: ReadonlyArray<{ rowid: number | bigint; distance: number }>,
  ): Map<number, { unitId: string; unitType: IndexedUnitType }> {
    const metaById = new Map<number, { unitId: string; unitType: IndexedUnitType }>()
    const chunkIds: number[] = []
    for (let offset = 0; offset < matches.length; offset += maxMetaInChunkSize) {
      const end = Math.min(offset + maxMetaInChunkSize, matches.length)
      chunkIds.length = 0
      for (let i = offset; i < end; i += 1) {
        chunkIds.push(Number(matches[i]!.rowid))
      }
      const rows = getLookupMetaInStmt(chunkIds.length).all(...chunkIds)
      for (const row of rows) {
        metaById.set(row.id, { unitId: row.unitId, unitType: row.unitType })
      }
    }
    return metaById
  }

  function deleteEmbeddingMetaRows(metas: Array<{ id: number; tableName: string }>) {
    for (const meta of metas) {
      if (vecTableNamePattern.test(meta.tableName) && createdVecTables.has(meta.tableName)) {
        getVecStatements(meta.tableName).deleteByRowId.run(BigInt(meta.id))
      }
      deleteMetaByIdStmt.run(meta.id)
    }
  }

  const upsertFtsBatchTx = sqlite.transaction((entries: readonly FtsUpsertEntry[]) => {
    for (const entry of entries) {
      const existing = selectFtsMapByUnitStmt.get(entry.unitId) as { ftsRowid: number } | undefined
      if (existing) {
        deleteFtsByRowIdStmt.run(existing.ftsRowid)
      }
      const info = insertFtsStmt.run(
        entry.unitId,
        entry.unitType,
        entry.courseId,
        entry.codeTokens,
        entry.segmentedText,
      )
      upsertFtsMapStmt.run(entry.unitId, entry.courseId, Number(info.lastInsertRowid))
    }
  })

  const deleteFtsByUnitIdsTx = sqlite.transaction((unitIds: readonly string[]) => {
    const unique = [...new Set(unitIds)]
    for (let offset = 0; offset < unique.length; offset += maxMetaInChunkSize) {
      const chunk = unique.slice(offset, offset + maxMetaInChunkSize)
      if (chunk.length === 1) {
        const existing = selectFtsMapByUnitStmt.get(chunk[0]!) as { ftsRowid: number } | undefined
        if (existing) {
          deleteFtsByRowIdStmt.run(existing.ftsRowid)
          deleteFtsMapByUnitStmt.run(chunk[0]!)
        }
        continue
      }
      const placeholders = Array.from<string>({ length: chunk.length }).fill('?').join(', ')
      const rows = sqlite
        .prepare<string[], { ftsRowid: number }>(
          `SELECT fts_rowid AS ftsRowid FROM fts_unit_map WHERE unit_id IN (${placeholders})`,
        )
        .all(...chunk)
      for (const row of rows) {
        deleteFtsByRowIdStmt.run(row.ftsRowid)
      }
      if (rows.length > 0) {
        sqlite.prepare<string[]>(`DELETE FROM fts_unit_map WHERE unit_id IN (${placeholders})`).run(...chunk)
      }
    }
  })

  const upsertEmbeddingsTx = sqlite.transaction(
    (
      prepared: Array<{
        entry: EmbeddingUpsertEntry
        tableName: string
        modelKey: string
        vecFloat: Float32Array
      }>,
    ) => {
      for (const { entry, tableName, modelKey, vecFloat } of prepared) {
        const vecStmts = getVecStatements(tableName)
        const existing = selectMetaByUnitStmt.get(tableName, entry.unitId, entry.channel) as
          | { id: number; tableName: string }
          | undefined
        if (existing) {
          vecStmts.deleteByRowId.run(BigInt(existing.id))
          deleteMetaByIdStmt.run(existing.id)
        }
        const info = insertMetaStmt.run(
          tableName,
          entry.unitId,
          entry.unitType,
          entry.channel,
          entry.courseId,
          modelKey,
        )
        const metaId = BigInt(info.lastInsertRowid)
        vecStmts.insert.run(metaId, vecFloat)
      }
    },
  )

  const deleteEmbeddingsByUnitIdsTx = sqlite.transaction((unitIds: readonly string[]) => {
    const unique = [...new Set(unitIds)]
    for (let offset = 0; offset < unique.length; offset += maxMetaInChunkSize) {
      const chunk = unique.slice(offset, offset + maxMetaInChunkSize)
      if (chunk.length === 1) {
        const metas = selectAllMetaByUnitStmt.all(chunk[0]!) as Array<{ id: number; tableName: string }>
        deleteEmbeddingMetaRows(metas)
        continue
      }
      const placeholders = Array.from<string>({ length: chunk.length }).fill('?').join(', ')
      const metas = sqlite
        .prepare<string[], { id: number; tableName: string }>(
          `SELECT id, table_name AS tableName FROM embedding_meta WHERE unit_id IN (${placeholders})`,
        )
        .all(...chunk)
      deleteEmbeddingMetaRows(metas)
    }
  })

  const deleteCourseIndexDataTx = sqlite.transaction((courseId: string) => {
    const ftsRows = selectFtsMapByCourseStmt.all(courseId) as Array<{ ftsRowid: number }>
    for (const row of ftsRows) {
      deleteFtsByRowIdStmt.run(row.ftsRowid)
    }
    deleteFtsMapByCourseStmt.run(courseId)
    const metas = selectMetaByCourseStmt.all(courseId) as Array<{ id: number; tableName: string }>
    deleteEmbeddingMetaRows(metas)
  })

  function upsertEmbeddingsBatch(entries: readonly EmbeddingUpsertEntry[]): void {
    const prepared: Array<{
      entry: EmbeddingUpsertEntry
      tableName: string
      modelKey: string
      vecFloat: Float32Array
    }> = []
    let lastCourseId: string | undefined
    let lastChannel: VectorChannel | undefined
    let lastModelName: string | undefined
    let lastDimension = -1
    let lastTableName = ''
    let lastModelKey = ''

    for (const entry of entries) {
      if (!isValidVector(entry.vector)) {
        continue
      }
      const dim = entry.vector.length
      if (
        entry.courseId !== lastCourseId ||
        entry.channel !== lastChannel ||
        entry.modelName !== lastModelName ||
        dim !== lastDimension
      ) {
        lastTableName = ensureVecTable(entry.courseId, entry.channel, entry.modelName, dim)
        lastModelKey = `${entry.modelName}:${dim}`
        lastCourseId = entry.courseId
        lastChannel = entry.channel
        lastModelName = entry.modelName
        lastDimension = dim
      }
      prepared.push({
        entry,
        tableName: lastTableName,
        modelKey: lastModelKey,
        vecFloat: new Float32Array(entry.vector),
      })
    }
    if (prepared.length === 0) {
      return
    }
    upsertEmbeddingsTx(prepared)
  }

  return {
    sqlite,
    db,
    dataDir,
    ensureSubdir,

    getGatewaySettings(): GatewaySettings {
      const row = selectSettingStmt.get(gatewaySettingKey) as { value: string } | undefined
      if (!row) {
        return defaultGatewaySettingsFromEnv()
      }
      if (row.value === cachedSettingsRaw && cachedSettingsValue) {
        return { ...cachedSettingsValue }
      }
      let raw: unknown
      try {
        raw = JSON.parse(row.value)
      } catch {
        return defaultGatewaySettingsFromEnv()
      }
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return defaultGatewaySettingsFromEnv()
      }
      const record = raw as Record<string, unknown>
      let usedDefaults = false
      if (!hasText(typeof record['chatModel'] === 'string' ? record['chatModel'] : undefined)) {
        const fallbackChat =
          typeof record['reasoningModel'] === 'string' && hasText(record['reasoningModel'])
            ? record['reasoningModel']
            : defaultGatewaySettingsFromEnv().chatModel
        record['chatModel'] = fallbackChat
        usedDefaults = true
      }
      if (typeof record['exaApiKey'] !== 'string') {
        record['exaApiKey'] = defaultGatewaySettingsFromEnv().exaApiKey
        usedDefaults = true
      }
      const parsed = gatewaySettingsSchema.safeParse(record)
      if (!parsed.success) {
        return defaultGatewaySettingsFromEnv()
      }
      if (!usedDefaults) {
        cachedSettingsRaw = row.value
        cachedSettingsValue = parsed.data
      }
      return { ...parsed.data }
    },

    saveGatewaySettings(settings: z.input<typeof gatewaySettingsSchema>): GatewaySettings {
      const validated = gatewaySettingsSchema.parse(settings)
      const serialized = JSON.stringify(validated)
      upsertSettingStmt.run(gatewaySettingKey, serialized)
      cachedSettingsRaw = serialized
      cachedSettingsValue = validated
      return { ...validated }
    },

    upsertFts(entry) {
      upsertFtsBatchTx([entry])
    },

    upsertFtsBatch(entries) {
      if (entries.length === 0) {
        return
      }
      upsertFtsBatchTx(entries)
    },

    deleteFtsByUnitIds(unitIds) {
      if (unitIds.length === 0) {
        return
      }
      deleteFtsByUnitIdsTx(unitIds)
    },

    searchFts(courseId, queryExpr, limit) {
      const safeLimit = normalizeSearchLimit(limit)
      if (safeLimit === 0 || !queryExpr.trim() || queryExpr.includes('\0') || queryExpr.length > maxFtsQueryLength) {
        return []
      }
      return searchFtsStmt.all(queryExpr, courseId, safeLimit) as FtsSearchHit[]
    },

    upsertEmbedding(entry) {
      upsertEmbeddingsBatch([entry])
    },

    upsertEmbeddingsBatch,

    deleteEmbeddingsByUnitIds(unitIds) {
      if (unitIds.length === 0) {
        return
      }
      deleteEmbeddingsByUnitIdsTx(unitIds)
    },

    deleteCourseIndexData(courseId) {
      deleteCourseIndexDataTx(courseId)
    },

    searchEmbeddings({ courseId, channel, modelName, queryVector, limit }) {
      const safeLimit = normalizeSearchLimit(limit)
      if (safeLimit === 0 || !isValidVector(queryVector)) {
        return []
      }
      const tableName = vecTableName(courseId, channel, modelName, queryVector.length)
      if (!createdVecTables.has(tableName)) {
        return []
      }
      const vecStmts = getVecStatements(tableName)
      const countRow = vecStmts.count.get(safeLimit) as { count: number }
      if (countRow.count === 0) {
        return []
      }
      const matches = vecStmts.match.all(new Float32Array(queryVector), countRow.count) as Array<{
        rowid: number | bigint
        distance: number
      }>
      if (matches.length === 0) {
        return []
      }

      const metaById = fetchEmbeddingMetaMap(matches)
      const results: VecSearchHit[] = []
      for (const match of matches) {
        const meta = metaById.get(Number(match.rowid))
        if (meta) {
          results.push({
            unitId: meta.unitId,
            unitType: meta.unitType,
            distance: match.distance,
          })
        }
      }
      return results
    },

    close() {
      sqlite.close()
    },
  }
}
