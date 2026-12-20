import type { StudyNoteRecord } from './types.ts'
import type { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { hasText } from '../config/settings.ts'
import { exportStudyNoteTypstBundle } from './typst-exporter.ts'

const execFileAsync = promisify(execFile)
const defaultCompileTimeoutMs = 60_000
const maxGeneratedPdfBytes = 64 * 1024 * 1024

export interface TypstCompileOptions {
  typstBin?: string
  fontPaths?: string[]
  timeoutMs?: number
}

export async function compileTypstBundleToPdf(
  bundle: { cornellTyp: string; noteTyp: string },
  options?: TypstCompileOptions,
): Promise<Buffer> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'unicourse-typst-'))
  try {
    await Promise.all([
      writeFile(path.join(tmpDir, 'cornell.typ'), bundle.cornellTyp, 'utf8'),
      writeFile(path.join(tmpDir, 'notes.typ'), bundle.noteTyp, 'utf8'),
    ])

    const typstBin = hasText(options?.typstBin)
      ? options.typstBin
      : hasText(process.env['TYPST_BIN'])
        ? process.env['TYPST_BIN']
        : 'typst'
    const args = ['compile', '--root', tmpDir]
    for (const fontPath of options?.fontPaths ?? []) {
      if (hasText(fontPath)) {
        args.push('--font-path', path.resolve(fontPath))
      }
    }
    args.push('notes.typ', 'notes.pdf')

    const rawTimeout = options?.timeoutMs
    const timeoutMs =
      rawTimeout !== undefined && Number.isFinite(rawTimeout)
        ? Math.max(50, Math.trunc(rawTimeout))
        : defaultCompileTimeoutMs

    try {
      await execFileAsync(typstBin, args, {
        cwd: tmpDir,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      })
    } catch (error) {
      const stderr =
        typeof error === 'object' && error !== null && 'stderr' in error
          ? String((error as { stderr?: unknown }).stderr ?? '').trim()
          : ''
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Typst PDF 编译失败: ${stderr || message}`, { cause: error })
    }

    const pdfPath = path.join(tmpDir, 'notes.pdf')
    const pdfInfo = await stat(pdfPath)
    if (pdfInfo.size > maxGeneratedPdfBytes) {
      throw new Error(`Typst 生成的 PDF 超出大小限制 (${pdfInfo.size} bytes)`)
    }

    const pdfBuffer = await readFile(pdfPath)
    if (pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Typst 编译未生成有效 PDF 文件')
    }
    return pdfBuffer
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
}

export async function compileStudyNoteToPdf(
  note: StudyNoteRecord,
  courseName: string,
  options?: TypstCompileOptions & { includeCitations?: boolean },
): Promise<Buffer> {
  const bundle = exportStudyNoteTypstBundle(
    note,
    courseName,
    options?.includeCitations !== undefined ? { includeCitations: options.includeCitations } : undefined,
  )
  return compileTypstBundleToPdf(bundle, options)
}
