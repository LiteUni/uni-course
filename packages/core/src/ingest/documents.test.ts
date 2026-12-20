import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import { deflateRawSync } from 'node:zlib'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isWithinPath, resolveSafeChildPath } from '../config/paths.ts'
import {
  containsPuaChars,
  courseNodes,
  cropNormalizedRegion,
  cropNormalizedRegions,
  defaultGatewaySettingsFromEnv,
  deleteSourceAndAssets,
  encodeImageForGateway,
  evidenceUnits,
  extractAndRenderPdfPages,
  extractDocxMarkdown,
  extractHtmlNoteMarkdown,
  getPdfPageCount,
  hybridSearch,
  inferSourceKindFromPath,
  ingestAudioOrVideo,
  MagpieGateway,
  processSourceIngestion,
  registerDirectorySources,
  registerSourceAsset,
  registerSourceAssetFromStagedFile,
  renderPdfPagesToPng,
  resolveRenderedPagePath,
  sanitizeNativeText,
  scanCourseDirectory,
  sliceRawAudioClip,
  sliceRawAudioClipBytes,
  sources,
} from '../index.ts'
import { createTestResources, seedCourse, seedCourseNode, seedSource } from '../test-helpers.ts'

const execFileAsync = promisify(execFile)

const resources = createTestResources()

afterEach(() => {
  resources.cleanup()
})

function buildMinimalZipBuffer(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localSig = Buffer.from('PK\u0003\u0004', 'latin1').readUInt32LE(0)
  const centralSig = Buffer.from('PK\u0001\u0002', 'latin1').readUInt32LE(0)
  const eocdSig = Buffer.from('PK\u0005\u0006', 'latin1').readUInt32LE(0)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const compressed = deflateRawSync(entry.content)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(localSig, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.content.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(centralSig, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(entry.content.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    locals.push(local, compressed)
    centrals.push(central)
    offset += local.length + compressed.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(eocdSig, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, eocd])
}

describe('pua font detection and image region cropping', () => {
  it('detects and cleans PowerPoint Symbol PUA glyphs from native PDF text', () => {
    const polluted = '圆轴扭转剪应力 \uF074 = T\uF072 / I_p'
    expect(containsPuaChars(polluted)).toBe(true)
    expect(containsPuaChars('正应力 σ = M y / I_z')).toBe(false)

    const cleaned = sanitizeNativeText(polluted)
    expect(containsPuaChars(cleaned)).toBe(false)
    expect(cleaned).toContain('圆轴扭转剪应力')
  })

  it('crops normalized bounding box coordinates into a PNG file', async () => {
    const dir = resources.makeTempDir('unicourse-crop-')
    const sourcePath = path.join(dir, 'page.png')
    const outPath = path.join(dir, 'crop.png')

    await sharp({
      create: {
        width: 400,
        height: 200,
        channels: 3,
        background: { r: 245, g: 245, b: 245 },
      },
    })
      .png()
      .toFile(sourcePath)

    await cropNormalizedRegion({
      sourceImagePath: sourcePath,
      bbox: [200, 100, 700, 600],
      outputPngPath: outPath,
    })

    const meta = await sharp(outPath).metadata()
    expect(meta.format).toBe('png')
    expect(meta.width).toBeGreaterThan(180)
    expect(meta.width).toBeLessThan(260)
    expect(meta.height).toBeGreaterThan(80)
    expect(meta.height).toBeLessThan(140)
  })
})

describe('directory importer boundary matching and kind classification', () => {
  it('enforces path segment boundaries on filterSubpaths and classifies slides, homework, and answer screenshots', () => {
    const root = resources.makeTempDir('unicourse-dir-')
    mkdirSync(path.join(root, '课件/1'), { recursive: true })
    mkdirSync(path.join(root, '课件/10'), { recursive: true })
    mkdirSync(path.join(root, '课件/11'), { recursive: true })
    mkdirSync(path.join(root, '作业/8'), { recursive: true })

    writeFileSync(path.join(root, '课件/1/材力1.pdf'), 'a')
    writeFileSync(path.join(root, '课件/10/材力10.pdf'), 'b')
    writeFileSync(path.join(root, '课件/11/材力11.pdf'), 'c')
    writeFileSync(path.join(root, '作业/8/第8次作业习题.pdf'), 'd')
    writeFileSync(path.join(root, '作业/8/Screenshot_20261107_015111_Samsung Notes.jpg'), 'e')

    const scanned = scanCourseDirectory(root, ['课件/1', '作业/8'])
    const relPaths = scanned.map(f => f.relPath)
    expect(relPaths).toContain('课件/1/材力1.pdf')
    expect(relPaths).toContain('作业/8/第8次作业习题.pdf')
    expect(relPaths).toContain('作业/8/Screenshot_20261107_015111_Samsung Notes.jpg')
    expect(relPaths).not.toContain('课件/10/材力10.pdf')
    expect(relPaths).not.toContain('课件/11/材力11.pdf')

    const byRel = new Map(scanned.map(f => [f.relPath, f.kind]))
    expect(byRel.get('课件/1/材力1.pdf')).toBe('slides')
    expect(byRel.get('作业/8/第8次作业习题.pdf')).toBe('homework')
    expect(byRel.get('作业/8/Screenshot_20261107_015111_Samsung Notes.jpg')).toBe('answer_key')

    mkdirSync(path.join(root, '上课录音/1201'), { recursive: true })
    mkdirSync(path.join(root, '上课录音/1020'), { recursive: true })
    writeFileSync(path.join(root, '上课录音/1201/材料力学习题精讲.md'), '# 习题精讲\n')
    writeFileSync(path.join(root, '上课录音/1020/梁弯曲切应力.m4a'), 'audio')
    writeFileSync(path.join(root, '上课录音/1201/总结卡片.html'), '<html></html>')
    writeFileSync(path.join(root, '上课录音/1201/extra.bin'), 'bin')

    const audioAndNotes = scanCourseDirectory(root, ['上课录音'])
    const audioNotesByRel = new Map(audioAndNotes.map(f => [f.relPath, f.kind]))
    expect(audioNotesByRel.get('上课录音/1201/材料力学习题精讲.md')).toBe('notes')
    expect(audioNotesByRel.get('上课录音/1020/梁弯曲切应力.m4a')).toBe('audio')
    expect(audioNotesByRel.get('上课录音/1201/总结卡片.html')).toBe('notes')
    expect(audioNotesByRel.has('上课录音/1201/extra.bin')).toBe(false)

    const realMaterialsDir = '/Users/mzwing/Downloads/材料力学'
    if (existsSync(realMaterialsDir)) {
      const realScan = scanCourseDirectory(realMaterialsDir, ['课件/1', '作业/8'])
      const realPaths = realScan.map(f => f.relPath)
      expect(realPaths.some(p => p.startsWith('课件/1/'))).toBe(true)
      expect(realPaths.some(p => p.startsWith('课件/10/'))).toBe(false)
      expect(realPaths.some(p => p.startsWith('课件/11/'))).toBe(false)
      expect(realScan.find(f => f.filename === '第8次作业习题.pdf')?.kind).toBe('homework')
      expect(realScan.find(f => f.filename === 'Screenshot_20261107_015111_Samsung Notes.jpg')?.kind).toBe('answer_key')
    }

    expect(inferSourceKindFromPath('英语六级翻译模板与范文.docx')).toBe('notes')
    expect(inferSourceKindFromPath('四六级作文12句保分模板+真题范文 .pdf')).toBe('slides')
    expect(inferSourceKindFromPath('英语六级作文高分模板/10、现象解释型.pdf')).toBe('slides')
    expect(
      inferSourceKindFromPath('大学英语六级历年真题详解+全真模拟卷 2017最新版 (韦晓亮主编, 韦晓亮主编, 韦晓亮) .pdf'),
    ).toBe('textbook')
    expect(inferSourceKindFromPath('星火英语 简 大学英语六级写作100篇.pdf')).toBe('textbook')

    const cet6Dir = '/Users/mzwing/Downloads/英语六级'
    if (existsSync(cet6Dir)) {
      const cetScan = scanCourseDirectory(cet6Dir)
      expect(cetScan).toHaveLength(30)
      expect(cetScan.filter(f => f.kind === 'textbook')).toHaveLength(5)
      expect(cetScan.filter(f => f.kind === 'slides')).toHaveLength(24)
      expect(cetScan.filter(f => f.kind === 'notes')).toHaveLength(1)
      expect(cetScan.every(f => f.title === f.title.trim())).toBe(true)
    }
  })
})

describe('markdown, docx, and html note ingestion', () => {
  it('parses recorder timestamps, chunks long sections, sets pageCount, and avoids orphan nodes', async () => {
    const { database } = resources.openTestDb('unicourse-notes-')

    seedCourse(database, { id: 'course-notes', name: '材料力学' })
    seedCourseNode(database, {
      id: 'node-bend',
      courseId: 'course-notes',
      title: '六、弯曲应力',
      summary: '弯曲正应力与切应力公式推导',
      pageStart: 1,
      pageEnd: 30,
    })

    const longBody = Array.from({ length: 30 }, (_, i) => `弯曲切应力公式第${i + 1}步推导强调静矩与惯性矩区分。`).join(
      '',
    )
    const mdContent = [
      '> # **梁弯曲切应力推导**',
      '',
      '## **待办**',
      '',
      '- 请完成课后复习',
      '',
      '**01:23**',
      '',
      longBody,
      '',
      '**教师 05:10**',
      '',
      '公式中的惯性矩针对整个横截面。',
      '',
      '###### **文档部分内容由AI生成，仅供参考**',
    ].join('\n')

    const { source } = registerSourceAsset({
      database,
      courseId: 'course-notes',
      kind: 'notes',
      title: '1020 弯曲切应力笔记',
      filename: 'notes.md',
      buffer: Buffer.from(mdContent, 'utf8'),
    })

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'embedTexts').mockImplementation(async texts => ({
      modelUsed: 'stub-embed',
      vectors: texts.map(() => [1, 0, 0, 0]),
    }))

    const processed = await processSourceIngestion(database, gateway, source.id)
    const units = database.db
      .select()
      .from(evidenceUnits)
      .where(eq(evidenceUnits.sourceId, source.id))
      .all()
      .sort((a, b) => (a.pageNumber ?? 0) - (b.pageNumber ?? 0))

    const allNodes = database.db.select().from(courseNodes).where(eq(courseNodes.courseId, 'course-notes')).all()
    expect(allNodes).toHaveLength(1)
    expect(processed.status).toBe('ready')
    expect(units.length).toBeGreaterThanOrEqual(4)
    expect(processed.pageCount).toBe(units.length)
    expect(units.map(u => u.pageNumber)).toEqual(units.map((_, idx) => idx + 1))
    expect(units.every(u => u.kind === 'note_block' && u.markdownText.length <= 600)).toBe(true)
    expect(units.some(u => u.markdownText.includes('文档部分内容由AI生成'))).toBe(false)
    expect(units.some(u => u.nodeId === 'node-bend')).toBe(true)
  })

  it('extracts docx headings, tables, and entities into indexed note blocks', async () => {
    const { database } = resources.openTestDb('unicourse-docx-')
    seedCourse(database, { id: 'cet6', name: '大学英语六级' })

    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>一、传统文化</w:t></w:r></w:p>
    <w:p><w:r><w:t>Chinese lanterns originated in the Western Han Dynasty &amp; became a symbol.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>表达</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>译文</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>文化遗产</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>cultural heritage</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`

    const docxBuffer = buildMinimalZipBuffer([{ name: 'word/document.xml', content: Buffer.from(documentXml, 'utf8') }])
    const markdown = extractDocxMarkdown(docxBuffer)
    expect(markdown).toContain('## 一、传统文化')
    expect(markdown).toContain('Western Han Dynasty & became a symbol.')
    expect(markdown).toContain('| 文化遗产 | cultural heritage |')

    const { source } = registerSourceAsset({
      database,
      courseId: 'cet6',
      kind: 'notes',
      title: '六级翻译模板',
      filename: 'templates.docx',
      buffer: docxBuffer,
    })
    expect(source.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'embedTexts').mockImplementation(async texts => ({
      modelUsed: 'stub-embed',
      vectors: texts.map(() => [0, 1, 0, 0]),
    }))

    const processed = await processSourceIngestion(database, gateway, source.id)
    expect(processed.status).toBe('ready')
    expect(processed.pageCount).toBeGreaterThanOrEqual(1)

    const hits = await hybridSearch(database, gateway, { courseId: 'cet6', query: 'cultural heritage', limit: 4 })
    expect(hits.length).toBeGreaterThanOrEqual(1)
    expect(hits[0]?.sourceId).toBe(source.id)

    const realDocxPath = '/Users/mzwing/Downloads/英语六级/英语六级翻译模板与范文.docx'
    if (existsSync(realDocxPath)) {
      const realMarkdown = extractDocxMarkdown(realDocxPath)
      expect(realMarkdown).toContain('## 一、传统文化')
      expect(realMarkdown.length).toBeGreaterThan(8000)
    }
  })

  it('extracts HTML summary cards cleanly into indexed note blocks', async () => {
    const { database } = resources.openTestDb('unicourse-html-')
    seedCourse(database, { id: 'pchem', name: '物理化学' })

    const htmlDoc = `<!DOCTYPE html>
<html><head><style>.hero{color:red}</style></head>
<body>
  <main>
    <svg><path d="M0 0 L10 10"/></svg>
    <h1>化学平衡核心框架</h1>
    <h2>van't Hoff 等压方程</h2>
    <p>吸热反应 &Delta;H &gt; 0，升温平衡常数增大&nbsp;。</p>
    <ul><li>等温等压加惰性气体：平衡向气体分子数增多方向移动</li></ul>
  </main>
  <script type="application/json">{"ignored":true}</script>
</body></html>`

    const extracted = extractHtmlNoteMarkdown(htmlDoc)
    expect(extracted).toContain('# 化学平衡核心框架')
    expect(extracted).toContain("## van't Hoff 等压方程")
    expect(extracted).toContain('- 等温等压加惰性气体：平衡向气体分子数增多方向移动')
    expect(extracted).not.toContain('color:red')
    expect(extracted).not.toContain('ignored')
    expect(extracted).not.toContain('M0 0 L10 10')

    const { source } = registerSourceAsset({
      database,
      courseId: 'pchem',
      kind: 'notes',
      title: '化学平衡速览',
      filename: 'summary.html',
      buffer: Buffer.from(htmlDoc, 'utf8'),
    })
    expect(source.mimeType).toBe('text/html')

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'embedTexts').mockResolvedValueOnce({
      modelUsed: 'stub-embed',
      vectors: [[1, 0, 0, 0]],
    })

    const processed = await processSourceIngestion(database, gateway, source.id)
    expect(processed.status).toBe('ready')
    expect(processed.pageCount).toBeGreaterThanOrEqual(1)

    const units = database.db.select().from(evidenceUnits).where(eq(evidenceUnits.sourceId, source.id)).all()
    expect(units.every(u => u.kind === 'note_block')).toBe(true)
  })
})

describe('ingest security hardening (path traversal, symlink escapes, zip-slip/bombs, image bombs, subprocess safety)', () => {
  it('blocks symlink escapes, symlink loops, broken symlinks, and .. filterSubpaths during directory import', () => {
    const { database } = resources.openTestDb('unicourse-dir-sec-')
    seedCourse(database, { id: 'c-sec', name: '安全测试' })

    const root = resources.makeTempDir('unicourse-import-root-')
    const outside = resources.makeTempDir('unicourse-import-outside-')
    writeFileSync(path.join(outside, 'secret.md'), '# Secret outside file')
    mkdirSync(path.join(root, 'notes'), { recursive: true })
    writeFileSync(path.join(root, 'notes/valid.md'), '# Valid note')

    symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'notes/escape-file.md'))
    symlinkSync(outside, path.join(root, 'escape-dir'))
    symlinkSync(root, path.join(root, 'notes/loop'))
    symlinkSync(path.join(root, 'missing.md'), path.join(root, 'notes/dangling.md'))

    const scanned = scanCourseDirectory(root)
    expect(scanned.map(f => f.relPath)).toEqual(['notes/valid.md'])

    expect(scanCourseDirectory(root, ['../outside'])).toEqual([])
    const firstPass = registerDirectorySources({ database, courseId: 'c-sec', dirPath: root })
    expect(firstPass).toHaveLength(1)
    expect(firstPass[0]!.deduplicated).toBe(false)

    const secondPass = registerDirectorySources({ database, courseId: 'c-sec', dirPath: root })
    expect(secondPass).toHaveLength(1)
    expect(secondPass[0]!.deduplicated).toBe(true)
  })

  it('rejects zip-slip entries, zip bombs, and invalid XML code points in docx, and strips NUL/template in html', () => {
    const zipSlipBuf = buildMinimalZipBuffer([
      { name: '../../evil.txt', content: Buffer.from('pwn') },
      { name: 'word/document.xml', content: Buffer.from('<w:document><w:body/></w:document>') },
    ])
    expect(() => extractDocxMarkdown(zipSlipBuf)).toThrow(/Unsafe ZIP entry/i)

    const bombPayload = Buffer.alloc(34 * 1024 * 1024, 65)
    const bombBuf = buildMinimalZipBuffer([{ name: 'word/document.xml', content: bombPayload }])
    expect(() => extractDocxMarkdown(bombBuf)).toThrow(/size limit|maxOutputLength|Cannot create/i)

    const badEntityXml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello &#xFFFFFFFF; &#0; world</w:t></w:r></w:p></w:body></w:document>`
    const badEntityBuf = buildMinimalZipBuffer([{ name: 'word/document.xml', content: Buffer.from(badEntityXml) }])
    const extractedDocx = extractDocxMarkdown(badEntityBuf)
    expect(extractedDocx).toContain('Hello')
    expect(extractedDocx).not.toContain('\0')

    const nastyHtml = '<template><p>hidden</p></template><script>evil()</script ><p>Hi&#0; there</p>'
    const extractedHtml = extractHtmlNoteMarkdown(nastyHtml)
    expect(extractedHtml).toBe('Hi there')
  })

  it('enforces sharp pixel limits, safely clamps multi-region crops, and confines resolveRenderedPagePath and pipeline paths', async () => {
    const { dir, database } = resources.openTestDb('unicourse-pdf-sec-')
    seedCourse(database, { id: 'c-pdf', name: 'PDF 安全' })

    const outside = resources.makeTempDir('unicourse-pdf-outside-')
    const outsideFile = path.join(outside, 'secret.png')
    writeFileSync(outsideFile, 'secret')

    mkdirSync(path.join(dir, 'renders', 'src-1'), { recursive: true })
    writeFileSync(path.join(dir, 'renders', 'src-1', 'page-1.png'), 'ok')
    symlinkSync(outsideFile, path.join(dir, 'renders', 'src-1', 'page-2.png'))

    expect(resolveRenderedPagePath(dir, '../outside', 1)).toBeUndefined()
    expect(resolveRenderedPagePath(dir, 'src-1', 1, '../../secret.png')).toBeUndefined()
    expect(resolveRenderedPagePath(dir, 'src-1', 2)).toBeUndefined()
    expect(resolveRenderedPagePath(dir, 'src-1', 1)).toBe(path.join(dir, 'renders', 'src-1', 'page-1.png'))

    // 20000x20000 PNG IHDR (400MP > 80MP limit) triggers sharp pixel-limit protection without allocating image RAM
    const ihdrData = Buffer.alloc(13)
    ihdrData.writeUInt32BE(20_000, 0)
    ihdrData.writeUInt32BE(20_000, 4)
    ihdrData[8] = 8
    ihdrData[9] = 2
    const pngBomb = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.from([0, 0, 0, 13]),
      Buffer.from('IHDR', 'ascii'),
      ihdrData,
      Buffer.from([0, 0, 0, 0]),
    ])
    const bombPngPath = path.join(dir, 'bomb.png')
    writeFileSync(bombPngPath, pngBomb)
    await expect(encodeImageForGateway(bombPngPath)).rejects.toThrow(/pixel limit|corrupt|invalid/i)

    const samplePng = path.join(dir, 'sample.png')
    await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 240, g: 240, b: 240 } },
    })
      .png()
      .toFile(samplePng)

    const crop1 = path.join(dir, 'crops', 'p1.png')
    const crop2 = path.join(dir, 'crops', 'p2.png')
    await cropNormalizedRegions(samplePng, [
      { bbox: [100, 100, 500, 500], outputPngPath: crop1 },
      { bbox: [990, 990, 1000, 1000], outputPngPath: crop2 },
    ])
    expect(existsSync(crop1)).toBe(true)
    expect(existsSync(crop2)).toBe(true)
    await expect(
      cropNormalizedRegion({ sourceImagePath: samplePng, bbox: [Number.NaN, 0, 100, 100], outputPngPath: crop1 }),
    ).rejects.toThrow(/non-finite/i)

    expect(() =>
      registerSourceAsset({
        database,
        courseId: '../escape',
        kind: 'notes',
        title: 'bad',
        filename: 'bad.md',
        buffer: Buffer.from('x'),
      }),
    ).toThrow(/Invalid courseId/i)

    seedSource(database, {
      id: 'src-tampered',
      courseId: 'c-pdf',
      kind: 'notes',
      title: 'tampered',
      assetRelPath: path.relative(dir, outsideFile),
    })
    expect(deleteSourceAndAssets(database, 'src-tampered')).toBe(true)
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('prevents CLI option injection for dash-prefixed filenames and rejects escaping media paths', async () => {
    const dir = resources.makeTempDir('unicourse-cli-sec-')
    const dashPdf = path.join(dir, '-v.pdf')
    await expect(getPdfPageCount(dashPdf)).rejects.toThrow(/Unable to read page count|I\/O Error|Command failed/i)

    const wavPath = path.join(dir, '-dash.wav')
    await execFileAsync('ffmpeg', ['-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.3', '-y', wavPath], {
      timeout: 15_000,
    })
    const clip = await sliceRawAudioClip({
      assetPath: wavPath,
      startSec: Number.NaN,
      endSec: Number.POSITIVE_INFINITY,
      maxDurationSec: 2,
    })
    expect(clip.actualStartSec).toBe(0)
    expect(clip.actualEndSec).toBe(2)
    expect(clip.buffer.length).toBeGreaterThan(0)

    const { database } = resources.openTestDb('unicourse-media-sec-')
    seedCourse(database, { id: 'c-media', name: '媒体安全' })
    seedSource(database, {
      id: 'src-media-escape',
      courseId: 'c-media',
      kind: 'audio',
      title: 'escape',
      assetRelPath: '../../etc/passwd',
    })
    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    const src = database.db.select().from(sources).where(eq(sources.id, 'src-media-escape')).get()!
    await expect(ingestAudioOrVideo({ database, gateway, source: src })).rejects.toThrow(/escapes root/i)
  })

  it('enforces allowRoot=false on "/" and blocks canonical filterSubpaths bypasses via internal symlinks', () => {
    expect(isWithinPath('/', '/', false)).toBe(false)
    expect(() => resolveSafeChildPath('/', '.', { allowRoot: false })).toThrow(/escapes root/i)

    const dir = resources.makeTempDir('unicourse-filter-symlink-')
    mkdirSync(path.join(dir, 'allowed'), { recursive: true })
    mkdirSync(path.join(dir, 'secret'), { recursive: true })
    mkdirSync(path.join(dir, 'allowed', 'sub10'), { recursive: true })
    mkdirSync(path.join(dir, 'allowed', 'sub1'), { recursive: true })

    writeFileSync(path.join(dir, 'allowed', 'sub1', 'lecture.md'), '# kept')
    writeFileSync(path.join(dir, 'allowed', 'sub10', 'other.md'), '# ignored-prefix')
    writeFileSync(path.join(dir, 'secret', 'private.md'), '# secret')
    symlinkSync(path.join(dir, 'secret', 'private.md'), path.join(dir, 'allowed', 'sub1', 'leak-file.md'))
    symlinkSync(path.join(dir, 'secret'), path.join(dir, 'allowed', 'sub1', 'leak-dir'))

    const scanned = scanCourseDirectory(dir, ['allowed/sub1'])
    expect(scanned.map(item => item.relPath)).toEqual([path.join('allowed', 'sub1', 'lecture.md')])
  })

  it('extracts DOCX/HTML linearly without backtracking and enforces table/region/size limits', async () => {
    const dir = resources.makeTempDir('unicourse-wave2-parsers-')

    const thousandCols = '<w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc>'.repeat(1000)
    const spareRow = '<w:tr><w:tc><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc></w:tr>'.repeat(1001)
    const bombDocx = buildMinimalZipBuffer([
      {
        name: 'word/document.xml',
        content: Buffer.from(
          `<w:document><w:body><w:tbl><w:tr>${thousandCols}</w:tr>${spareRow}</w:tbl></w:body></w:document>`,
          'utf8',
        ),
      },
    ])
    expect(() => extractDocxMarkdown(bombDocx)).toThrow(/cell limit/i)

    const unclosedDocx = buildMinimalZipBuffer([
      {
        name: 'word/document.xml',
        content: Buffer.from('<w:document><w:body><w:p><w:r><w:t>safe</w:t></w:p><w:p><w:t>tail', 'utf8'),
      },
    ])
    expect(extractDocxMarkdown(unclosedDocx)).toContain('safe')

    expect(
      extractHtmlNoteMarkdown(
        '<div><template><span>hidden<template>nested</template>gone</span></template><p>kept</p></div>',
      ),
    ).toBe('kept')
    expect(extractHtmlNoteMarkdown('<script>const x = 1<div>hidden')).toBe('')
    expect(extractHtmlNoteMarkdown(`cell${' '.repeat(100_000)}|${' '.repeat(100_000)}`)).toBe('cell')

    const samplePng = path.join(dir, 'sample.png')
    await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toFile(samplePng)

    const tooManyRegions = Array.from({ length: 201 }, (_, idx) => ({
      bbox: [0, 0, 100, 100] as [number, number, number, number],
      outputPngPath: path.join(dir, `crop-${idx}.png`),
    }))
    await expect(cropNormalizedRegions(samplePng, tooManyRegions)).rejects.toThrow(/Too many crop regions/i)
  })

  it('blocks indirect media demuxers, clamps sliceRawAudioClipBytes, validates/sorts subtitles, and aborts active ingestion', async () => {
    const { database } = resources.openTestDb('unicourse-wave2-media-')
    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    seedCourse(database, { id: 'c-w2', name: '媒体与管道' })

    const fakePlaylist = registerSourceAsset({
      database,
      courseId: 'c-w2',
      kind: 'audio',
      title: 'evil-hls',
      filename: 'evil.mp3',
      buffer: Buffer.from(
        '\uFEFF #EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:1.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n',
        'utf8',
      ),
    })
    await expect(ingestAudioOrVideo({ database, gateway, source: fakePlaylist.source })).rejects.toThrow(
      /playlist or script header/i,
    )

    const fakeConcat = registerSourceAsset({
      database,
      courseId: 'c-w2',
      kind: 'video',
      title: 'evil-concat',
      filename: 'evil.mp4',
      buffer: Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n", 'utf8'),
    })
    await expect(ingestAudioOrVideo({ database, gateway, source: fakeConcat.source })).rejects.toThrow(
      /playlist or script header/i,
    )

    const dir = resources.makeTempDir('unicourse-clip-bytes-')
    const mixedObjs = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
      '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\n',
      '4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 12000 12000] >> endobj\n',
    ]
    let mixedPdf = '%PDF-1.4\n'
    const offsets = [0]
    for (const obj of mixedObjs) {
      offsets.push(mixedPdf.length)
      mixedPdf += obj
    }
    const xrefOffset = mixedPdf.length
    mixedPdf += 'xref\n0 5\n0000000000 65535 f \n'
    for (let idx = 1; idx <= 4; idx += 1) {
      mixedPdf += `${String(offsets[idx]).padStart(10, '0')} 00000 n \n`
    }
    mixedPdf += `trailer << /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
    const mixedPdfPath = path.join(dir, 'mixed-oversized.pdf')
    writeFileSync(mixedPdfPath, mixedPdf, 'latin1')
    await expect(renderPdfPagesToPng(mixedPdfPath, path.join(dir, 'renders'), 150)).rejects.toThrow(
      /PDF page 2 render dimensions .* exceed pixel limit/i,
    )

    const abortedPdf = new AbortController()
    abortedPdf.abort()
    await expect(
      extractAndRenderPdfPages(mixedPdfPath, path.join(dir, 'renders-aborted'), 2, 150, abortedPdf.signal),
    ).rejects.toThrow(/aborted/i)
    const wavPath = path.join(dir, 'tone.wav')
    await execFileAsync('ffmpeg', ['-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.5', '-y', wavPath], {
      timeout: 15_000,
    })

    const rawClip = await sliceRawAudioClipBytes({
      assetPath: wavPath,
      startSec: 0,
      endSec: 999,
      maxDurationSec: 999,
    })
    expect(rawClip.actualEndSec).toBeLessThanOrEqual(240)
    expect(Buffer.isBuffer(rawClip.buffer)).toBe(true)
    expect(rawClip.buffer.length).toBeGreaterThan(0)

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      sliceRawAudioClipBytes({
        assetPath: wavPath,
        startSec: 0,
        endSec: 1,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow()

    let requestSeen!: () => void
    const requestArrived = new Promise<void>(resolve => {
      requestSeen = resolve
    })
    const localServer = http.createServer((req, res) => {
      if (req.url?.includes('/embeddings')) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'embeddings disabled in test' }))
        return
      }
      requestSeen()
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    })
    await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', resolve))
    try {
      const addr = localServer.address() as { port: number }
      const localGateway = new MagpieGateway(() => ({
        ...defaultGatewaySettingsFromEnv(),
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      }))

      const srtRes = registerSourceAsset({
        database,
        courseId: 'c-w2',
        kind: 'audio',
        title: 'out-of-order',
        filename: 'subs.vtt',
        buffer: Buffer.from(
          'WEBVTT\n\n99:99:99.000 --> 99:99:99.500\ninvalid cue\n\n00:00:05.000 --> 00:00:07.000\nsecond\n\n00:00:01.000 --> 00:00:03.000\nfirst\n',
          'utf8',
        ),
      })
      await ingestAudioOrVideo({ database, gateway: localGateway, source: srtRes.source })
      const savedUnits = database.db
        .select()
        .from(evidenceUnits)
        .where(eq(evidenceUnits.sourceId, srtRes.source.id))
        .all()
      expect(savedUnits).toHaveLength(1)
      expect(savedUnits[0]!.markdownText).toBe('first\nsecond')
      expect(savedUnits[0]!.markdownText).not.toContain('invalid cue')

      const noteImg = await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: 250, g: 250, b: 250 } },
      })
        .png()
        .toBuffer()
      const imgSource = registerSourceAsset({
        database,
        courseId: 'c-w2',
        kind: 'notes',
        title: 'hang-note',
        filename: 'hang.png',
        buffer: noteImg,
      })

      await expect(
        processSourceIngestion(database, localGateway, imgSource.source.id, undefined, preAborted.signal),
      ).rejects.toThrow(/aborted/i)

      const runPromise = processSourceIngestion(database, localGateway, imgSource.source.id)
      await requestArrived
      expect(deleteSourceAndAssets(database, imgSource.source.id)).toBe(true)
      await expect(runPromise).rejects.toThrow(/aborted/i)
      expect(database.db.select().from(sources).where(eq(sources.id, imgSource.source.id)).get()).toBeUndefined()
    } finally {
      localServer.closeAllConnections()
      await new Promise<void>(resolve => localServer.close(() => resolve()))
    }
  })

  it('registers staged files via streaming SHA-256 hash, moves new assets, unlinks duplicates, and rejects unsafe courseId', async () => {
    const { dir, database } = resources.openTestDb('unicourse-staged-')
    seedCourse(database, { id: 'c-staged', name: '分片上传' })

    const stagingDir = resources.makeTempDir('unicourse-staging-src-')
    const payload = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(150_000, 0x41)])
    const expectedHash = createHash('sha256').update(payload).digest('hex')

    const badStaged = path.join(stagingDir, 'bad.pdf')
    writeFileSync(badStaged, payload)
    await expect(
      registerSourceAssetFromStagedFile({
        database,
        courseId: '../escape',
        kind: 'slides',
        title: 'bad',
        filename: 'bad.pdf',
        stagedFilePath: badStaged,
        mimeType: 'application/pdf',
      }),
    ).rejects.toThrow(/Invalid courseId/i)
    expect(existsSync(badStaged)).toBe(true)

    const firstStaged = path.join(stagingDir, 'first.pdf')
    writeFileSync(firstStaged, payload)
    const first = await registerSourceAssetFromStagedFile({
      database,
      courseId: 'c-staged',
      kind: 'slides',
      title: '第一讲',
      filename: 'lecture1.pdf',
      stagedFilePath: firstStaged,
      mimeType: 'application/pdf',
    })
    expect(first.deduplicated).toBe(false)
    expect(first.source.contentHash).toBe(expectedHash)
    expect(first.source.mimeType).toBe('application/pdf')
    expect(existsSync(firstStaged)).toBe(false)

    const storedPath = resolveSafeChildPath(dir, first.source.assetRelPath)
    expect(readFileSync(storedPath).equals(payload)).toBe(true)

    const dupStaged = path.join(stagingDir, 'dup.pdf')
    writeFileSync(dupStaged, payload)
    const dup = await registerSourceAssetFromStagedFile({
      database,
      courseId: 'c-staged',
      kind: 'slides',
      title: '重复上传',
      filename: 'lecture1-copy.pdf',
      stagedFilePath: dupStaged,
      mimeType: 'application/pdf',
    })
    expect(dup.deduplicated).toBe(true)
    expect(dup.source.id).toBe(first.source.id)
    expect(existsSync(dupStaged)).toBe(false)

    seedCourse(database, { id: 'c-concurrent', name: '并发上传' })
    const raceA = path.join(stagingDir, 'race-a.pdf')
    const raceB = path.join(stagingDir, 'race-b.pdf')
    writeFileSync(raceA, payload)
    writeFileSync(raceB, payload)
    const [resA, resB] = await Promise.all([
      registerSourceAssetFromStagedFile({
        database,
        courseId: 'c-concurrent',
        kind: 'slides',
        title: '并发 A',
        filename: 'race-a.pdf',
        stagedFilePath: raceA,
        mimeType: 'application/pdf',
      }),
      registerSourceAssetFromStagedFile({
        database,
        courseId: 'c-concurrent',
        kind: 'slides',
        title: '并发 B',
        filename: 'race-b.pdf',
        stagedFilePath: raceB,
        mimeType: 'application/pdf',
      }),
    ])
    expect(resA.source.id).toBe(resB.source.id)
    expect([resA.deduplicated, resB.deduplicated].sort()).toEqual([false, true])
    expect(existsSync(raceA)).toBe(false)
    expect(existsSync(raceB)).toBe(false)
    expect(database.db.select().from(sources).where(eq(sources.courseId, 'c-concurrent')).all()).toHaveLength(1)
    expect(readdirSync(path.join(dir, 'assets', 'c-concurrent'))).toHaveLength(1)
  })
})
