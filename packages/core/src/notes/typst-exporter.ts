import type { CornellModule, CornellRow, StudyNoteRecord } from './types.ts'
import { hasText } from '../config/settings.ts'
import { convertMarkdownSegmentToTypst, convertNoteMarkdownToTypst } from './typst/markup.ts'
import { escapeTypstText, formatTypstString, renderCornellTypTemplate } from './typst/templates.ts'

export { renderCornellTypTemplate } from './typst/templates.ts'

function renderModuleTypst(
  number: string,
  title: string,
  subtitle: string,
  rows: Array<{ cue: string; note: string }>,
): string {
  const rowEntries = rows.map(r => `  (\n    [${r.cue}],\n    [${r.note}],\n  ),`).join('\n')
  return `#module(${formatTypstString(number)}, ${formatTypstString(title)}, ${formatTypstString(subtitle)}, (\n${rowEntries}\n))`
}

function buildCueMarkup(row: CornellRow, includeCitations: boolean): string {
  return `*${escapeTypstText(row.cueTitle)}*\\\n${convertMarkdownSegmentToTypst(row.cueQuestion, includeCitations)}`
}

function expandModulesForTypst(modules: readonly CornellModule[], includeCitations: boolean): string {
  const chunks: string[] = []
  let seq = 1

  for (const mod of modules) {
    const num = String(seq).padStart(2, '0')
    seq += 1
    chunks.push(
      renderModuleTypst(
        num,
        mod.title,
        mod.subtitle,
        mod.rows.map(row => ({
          cue: buildCueMarkup(row, includeCitations),
          note: convertNoteMarkdownToTypst(row.noteMarkdown, includeCitations),
        })),
      ),
    )

    const answerRows = mod.rows.filter(r => hasText(r.answerMarkdown))
    if (mod.kind === 'self_test' && answerRows.length > 0) {
      const answerNum = String(seq).padStart(2, '0')
      seq += 1
      chunks.push(
        renderModuleTypst(
          answerNum,
          `${mod.title} · 参考答案`,
          mod.subtitle,
          answerRows.map((row, idx) => ({
            cue: `*答案 ${idx + 1}*\\\n${escapeTypstText(row.cueTitle)}`,
            note: convertNoteMarkdownToTypst(row.answerMarkdown ?? '', includeCitations),
          })),
        ),
      )
    }
  }

  return chunks.join('\n\n')
}

export function exportStudyNoteTypstBundle(
  note: StudyNoteRecord,
  courseName: string,
  options?: { includeCitations?: boolean },
): { cornellTyp: string; noteTyp: string } {
  const docTitle = `${courseName}｜${note.title}`
  const footerLabel = note.mode === 'preview' ? '自学预习讲义' : '自学复习讲义'
  const cornellTyp = renderCornellTypTemplate(docTitle, footerLabel)
  const includeCitations = options?.includeCitations ?? false
  const modulesBody = expandModulesForTypst(note.modules, includeCitations)
  const noteTyp = `#import "cornell.typ": *\n#show: setup\n\n${modulesBody}\n`
  return { cornellTyp, noteTyp }
}

export function exportStudyNoteToTypst(
  note: StudyNoteRecord,
  courseName: string,
  options?: { includeCitations?: boolean },
): { cornellTyp: string; noteTyp: string; combinedTyp: string } {
  const { cornellTyp, noteTyp } = exportStudyNoteTypstBundle(note, courseName, options)
  const setupMarker = '#show: setup\n\n'
  const bodyStart = noteTyp.indexOf(setupMarker)
  const modulesBody = bodyStart === -1 ? noteTyp : noteTyp.slice(bodyStart + setupMarker.length)
  const combinedTyp = `${cornellTyp}\n${setupMarker}${modulesBody}`
  return { cornellTyp, noteTyp, combinedTyp }
}
