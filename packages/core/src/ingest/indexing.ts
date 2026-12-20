import type {
  AppDatabase,
  EmbeddingUpsertEntry,
  FtsUpsertEntry,
  IndexedUnitType,
  VectorChannel,
} from '../db/database.ts'
import type { MagpieGateway } from '../gateway/client.ts'
import { redactSecrets } from '../gateway/http.ts'
import { extractProblemCodeVariants, segmentForFts } from '../retrieval/tokenizer.ts'

const maxFtsCodeHints = 64
const maxFtsCodeHintChars = 256
const maxFtsTextChars = 12_000
const maxFtsVisualChars = 6_000
const maxIndexBatchSize = 256

export interface IndexableRecord {
  courseId: string
  unitId: string
  unitType: IndexedUnitType
  codeHints: string[]
  textContent: string
  visualContent?: string
}

export function buildFtsEntry(record: IndexableRecord): FtsUpsertEntry {
  const codeTokens = new Set<string>()
  const boundedHints: string[] = []
  for (let i = 0; i < record.codeHints.length && boundedHints.length < maxFtsCodeHints; i += 1) {
    const clean = record.codeHints[i]!.replace(/\0/g, '').slice(0, maxFtsCodeHintChars).trim()
    if (clean) {
      boundedHints.push(clean)
      codeTokens.add(clean)
    }
  }
  const boundedText = record.textContent.slice(0, maxFtsTextChars)
  const boundedVisual = (record.visualContent ?? '').slice(0, maxFtsVisualChars)

  for (const variant of extractProblemCodeVariants(`${boundedHints.join(' ')} ${boundedText}`)) {
    codeTokens.add(variant)
  }
  const combinedText = boundedVisual ? `${boundedText}\n${boundedVisual}` : boundedText
  return {
    unitId: record.unitId,
    unitType: record.unitType,
    courseId: record.courseId,
    codeTokens: [...codeTokens].join(' '),
    segmentedText: segmentForFts(combinedText),
  }
}

function toEmbeddingEntries(
  records: readonly IndexableRecord[],
  vectors: readonly number[][],
  channel: VectorChannel,
  modelName: string,
): EmbeddingUpsertEntry[] {
  const entries: EmbeddingUpsertEntry[] = []
  for (let i = 0; i < records.length; i += 1) {
    const vector = vectors[i]
    const record = records[i]
    if (vector && record) {
      entries.push({
        courseId: record.courseId,
        channel,
        modelName,
        unitId: record.unitId,
        unitType: record.unitType,
        vector,
      })
    }
  }
  return entries
}

export async function indexCourseRecords(
  database: AppDatabase,
  gateway: MagpieGateway,
  records: IndexableRecord[],
  signal?: AbortSignal,
): Promise<void> {
  if (records.length === 0) {
    return
  }

  for (let offset = 0; offset < records.length; offset += maxIndexBatchSize) {
    const slice = records.slice(offset, offset + maxIndexBatchSize)
    database.upsertFtsBatch(slice.map(buildFtsEntry))
  }

  try {
    for (let offset = 0; offset < records.length; offset += maxIndexBatchSize) {
      if (signal?.aborted) {
        return
      }
      const slice = records.slice(offset, offset + maxIndexBatchSize)
      const textInputs = slice.map(r => r.textContent.slice(0, 6000))
      const textRes = await gateway.embedTexts(textInputs, 'passage', signal)
      database.upsertEmbeddingsBatch(toEmbeddingEntries(slice, textRes.vectors, 'text', textRes.modelUsed))

      const visualRecords = slice.filter(r => Boolean(r.visualContent?.trim()))
      if (visualRecords.length > 0) {
        const visualRes = await gateway.embedTexts(
          visualRecords.map(r => r.visualContent!.slice(0, 4000)),
          'passage',
          signal,
        )
        database.upsertEmbeddingsBatch(
          toEmbeddingEntries(visualRecords, visualRes.vectors, 'visual', visualRes.modelUsed),
        )
      }
    }
  } catch (error) {
    // Keep FTS5 and structural PageIndex usable even if upstream embedding quota fluctuates
    const msg = error instanceof Error ? error.message : String(error)
    console.warn(`Embedding batch skipped (${records.length} items): ${redactSecrets(msg)}`)
  }
}
