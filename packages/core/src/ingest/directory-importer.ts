import type { SourceKind } from '../config/settings.ts'
import type { AppDatabase } from '../db/database.ts'
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { isWithinPath } from '../config/paths.ts'
import { registerSourceAssetFromFile } from './pipeline.ts'

const supportedExtensions = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.flac',
  '.aac',
  '.mp4',
  '.mkv',
  '.mov',
  '.webm',
  '.md',
  '.txt',
  '.html',
  '.htm',
  '.docx',
  '.srt',
  '.vtt',
])

const kindPriority: Record<SourceKind, number> = {
  textbook: 1,
  slides: 2,
  notes: 3,
  homework: 4,
  exam: 5,
  answer_key: 6,
  audio: 7,
  video: 8,
}

const audioExtensions = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac', '.srt', '.vtt'])
const videoExtensions = new Set(['.mp4', '.mkv', '.mov', '.webm'])
const textNoteExtensions = new Set(['.md', '.txt', '.html', '.htm', '.docx'])
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp'])

const keywordKindRules: ReadonlyArray<{ kind: SourceKind; keywords: readonly string[] }> = [
  { kind: 'answer_key', keywords: ['答案', 'answer'] },
  {
    kind: 'textbook',
    keywords: ['教材', '课本', 'textbook', '主编', '详解', '试题集', '实战', '快速通关', '100篇', '300题'],
  },
  { kind: 'slides', keywords: ['课件', '讲义', 'slides', '模板', '范文', '句型', '搭配', '急救包'] },
  { kind: 'exam', keywords: ['试卷', '真题', '考题', 'exam'] },
  { kind: 'homework', keywords: ['作业', '习题', 'homework'] },
  { kind: 'notes', keywords: ['笔记', 'note'] },
]

export function inferSourceKindFromPath(relPath: string): SourceKind | undefined {
  const ext = path.extname(relPath).toLowerCase()
  if (!supportedExtensions.has(ext)) {
    return undefined
  }

  const lower = relPath.toLowerCase()
  const base = path.basename(relPath, ext).toLowerCase()

  if (audioExtensions.has(ext)) {
    return 'audio'
  }
  if (videoExtensions.has(ext)) {
    return 'video'
  }
  if (textNoteExtensions.has(ext)) {
    return 'notes'
  }
  if (base.startsWith('screenshot')) {
    return 'answer_key'
  }
  for (const rule of keywordKindRules) {
    if (rule.keywords.some(keyword => lower.includes(keyword))) {
      return rule.kind
    }
  }
  return imageExtensions.has(ext) ? 'notes' : 'slides'
}

export interface DiscoveredCourseFile {
  absPath: string
  relPath: string
  filename: string
  title: string
  kind: SourceKind
}

interface FilterTrieNode {
  includeSubtree: boolean
  children: Map<string, FilterTrieNode>
}

function buildFilterTrie(filterSubpaths?: string[]): { trie?: FilterTrieNode; hasInvalidOnly: boolean } {
  if (!filterSubpaths || filterSubpaths.length === 0) {
    return { hasInvalidOnly: false }
  }
  const root: FilterTrieNode = { includeSubtree: false, children: new Map() }
  let validCount = 0

  for (const sub of filterSubpaths) {
    const rawSegments = sub.split(/[/\\]+/).filter(seg => seg.length > 0 && seg !== '.')
    if (rawSegments.length === 0 || rawSegments.some(seg => seg === '..')) {
      continue
    }
    validCount += 1
    let node = root
    for (const seg of rawSegments) {
      if (node.includeSubtree) {
        break
      }
      let child = node.children.get(seg)
      if (!child) {
        child = { includeSubtree: false, children: new Map() }
        node.children.set(seg, child)
      }
      node = child
    }
    node.includeSubtree = true
    node.children.clear()
  }

  return validCount > 0 ? { trie: root, hasInvalidOnly: false } : { hasInvalidOnly: true }
}

function stepFilterTrie(node: FilterTrieNode, segment: string): FilterTrieNode | undefined {
  return node.includeSubtree ? node : node.children.get(segment)
}

function lookupCanonicalTrieNode(
  trieRoot: FilterTrieNode,
  realRoot: string,
  canonicalPath: string,
): FilterTrieNode | undefined {
  const rel = path.relative(realRoot, canonicalPath)
  if (!rel) {
    return trieRoot
  }
  let node: FilterTrieNode | undefined = trieRoot
  for (const seg of rel.split(path.sep)) {
    if (!seg) {
      continue
    }
    node = stepFilterTrie(node, seg)
    if (!node) {
      return undefined
    }
  }
  return node
}

export function scanCourseDirectory(rootDir: string, filterSubpaths?: string[]): DiscoveredCourseFile[] {
  const resolvedRoot = path.resolve(rootDir)
  const realRoot = realpathSync(resolvedRoot)
  const { trie: trieRoot, hasInvalidOnly } = buildFilterTrie(filterSubpaths)
  if (hasInvalidOnly) {
    return []
  }

  const visitedDirs = new Set<string>([realRoot])
  const discovered: DiscoveredCourseFile[] = []

  function walk(currentDir: string, lexicalFilter?: FilterTrieNode, canonicalFilter?: FilterTrieNode) {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'zh-Hans-CN'),
    )
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue
      }

      const nextLexical = lexicalFilter ? stepFilterTrie(lexicalFilter, entry.name) : undefined
      if (lexicalFilter && !nextLexical) {
        continue
      }

      const absPath = path.join(currentDir, entry.name)
      const isSymlink = entry.isSymbolicLink()
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      let realTarget: string | undefined

      if (isSymlink || (!isDir && !isFile)) {
        try {
          realTarget = realpathSync(absPath)
          if (!isWithinPath(realRoot, realTarget, true)) {
            continue
          }
          const st = statSync(realTarget)
          isDir = st.isDirectory()
          isFile = st.isFile()
        } catch {
          continue
        }
      }

      if (isDir) {
        try {
          const dirReal = realTarget ?? realpathSync(absPath)
          if (!isWithinPath(realRoot, dirReal, true) || visitedDirs.has(dirReal)) {
            continue
          }
          let nextCanonical = canonicalFilter ? stepFilterTrie(canonicalFilter, entry.name) : undefined
          if (isSymlink && trieRoot) {
            nextCanonical = lookupCanonicalTrieNode(trieRoot, realRoot, dirReal)
          }
          if (trieRoot && !nextCanonical) {
            continue
          }
          visitedDirs.add(dirReal)
          walk(absPath, nextLexical, nextCanonical)
        } catch {
          continue
        }
        continue
      }

      if (!isFile) {
        continue
      }
      if (trieRoot) {
        const lexicalAllowed = nextLexical?.includeSubtree === true
        const canonicalNode =
          isSymlink && realTarget !== undefined
            ? lookupCanonicalTrieNode(trieRoot, realRoot, realTarget)
            : canonicalFilter
              ? stepFilterTrie(canonicalFilter, entry.name)
              : undefined
        const canonicalAllowed = canonicalNode?.includeSubtree === true
        if (!lexicalAllowed || !canonicalAllowed) {
          continue
        }
      }

      const relPath = path.relative(resolvedRoot, absPath)
      const kind = inferSourceKindFromPath(relPath)
      if (!kind) {
        continue
      }
      discovered.push({
        absPath,
        relPath,
        filename: entry.name,
        title: path.basename(entry.name, path.extname(entry.name)).trim(),
        kind,
      })
    }
  }

  walk(resolvedRoot, trieRoot, trieRoot)

  discovered.sort((a, b) => {
    const pDiff = kindPriority[a.kind] - kindPriority[b.kind]
    if (pDiff !== 0) {
      return pDiff
    }
    return a.relPath.localeCompare(b.relPath, 'zh-Hans-CN', { numeric: true })
  })
  return discovered
}

export function registerDirectorySources(params: {
  database: AppDatabase
  courseId: string
  dirPath: string
  filterSubpaths?: string[]
}): Array<{ sourceId: string; kind: SourceKind; title: string; deduplicated: boolean }> {
  const realRoot = realpathSync(path.resolve(params.dirPath))
  const files = scanCourseDirectory(params.dirPath, params.filterSubpaths)
  const results: Array<{ sourceId: string; kind: SourceKind; title: string; deduplicated: boolean }> = []

  for (const file of files) {
    const realFile = realpathSync(file.absPath)
    if (!isWithinPath(realRoot, realFile)) {
      throw new Error(`File escaped import directory: ${file.relPath}`)
    }
    const lst = lstatSync(realFile)
    if (!lst.isFile()) {
      continue
    }

    const registered = registerSourceAssetFromFile({
      database: params.database,
      courseId: params.courseId,
      kind: file.kind,
      title: file.title,
      filename: file.filename,
      sourceFilePath: realFile,
    })
    results.push({
      sourceId: registered.source.id,
      kind: file.kind,
      title: registered.source.title,
      deduplicated: registered.deduplicated,
    })
  }
  return results
}
