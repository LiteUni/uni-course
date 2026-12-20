import type { AddressInfo } from 'node:net'
import { Buffer } from 'node:buffer'
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultGatewaySettingsFromEnv } from '../config/settings.ts'
import { openAppDatabase } from '../db/database.ts'
import { courseNodes, courses, evidenceUnits, sources, studyNotes } from '../db/schema.ts'
import { MagpieGateway } from '../gateway/client.ts'
import { deleteStudyNote, generateStudyNote, getStudyNote, listStudyNotes } from './generator.ts'
import { compileStudyNoteToPdf, compileTypstBundleToPdf } from './pdf-exporter.ts'
import { exportStudyNoteToTypst, exportStudyNoteTypstBundle, renderCornellTypTemplate } from './typst-exporter.ts'
import { convertNoteMarkdownToTypst } from './typst/markup.ts'

const tempDirs: string[] = []
const servers: http.Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
})

describe('cornell study notes generator and Typst exporter', () => {
  it('generates annotated Cornell notes, validates citations, persists them, and exports complete cornell.typ', async () => {
    const dir = makeTempDir('unicourse-notes-')
    const database = openAppDatabase(dir)
    const now = new Date().toISOString()

    const mockPayload = {
      title: '多组分系统与化学平衡复习讲义',
      subtitle: '第 1–3 讲',
      modules: [
        {
          number: '01',
          title: '偏摩尔量与化学势',
          subtitle: '第 1 讲',
          kind: 'concept',
          nodeId: 'node-pm',
          rows: [
            {
              cueTitle: '定义',
              cueQuestion: '固定哪些量？',
              noteMarkdown: [
                ':::key',
                '$$Z_B = \\left(\\frac{\\partial Z}{\\partial n_B}\\right)_{T,p,n_C}$$',
                ':::',
                '[[dline:等温、等压、其他组分不变]]，三个条件[[stress:缺一不可]][[aside:对 $T$、$p$ 求导不是偏摩尔量]]。',
                '[[wave:分子须为]][[ring:广度性质]][[wave:，本身是]][[ring:强度性质]] [[alert:常考判断题]]。',
                '[[hl:$Z = \\sum_B n_B Z_B$]]，详见 [[cite:page:src-1:2]] 与 [[cite:page:src-1:999]]。',
                ':::pitfall',
                '纯物质只有摩尔量 $Z_{m,B}^*$，不叫偏摩尔量。',
                ':::',
              ].join('\n'),
            },
          ],
        },
        {
          number: '02',
          title: '综合自测',
          subtitle: '第 1–3 讲',
          kind: 'self_test',
          nodeId: null,
          rows: [
            {
              cueTitle: '自测 1',
              cueQuestion: '偏摩尔量与化学势',
              noteMarkdown: '等温等压封闭系统总能用 $\\Delta G < 0$ 作自发判据吗？ [[cite:media:src-aud:10-40]]',
              answerMarkdown: '[[uline:不能]]，还要求不做非膨胀功 $W_f = 0$。',
            },
          ],
        },
      ],
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write(
        `data: ${JSON.stringify({
          model: 'stub-reasoning',
          choices: [{ delta: { content: JSON.stringify(mockPayload) }, finish_reason: 'stop' }],
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    try {
      database.db
        .insert(courses)
        .values({ id: 'course-pchem', name: '物理化学', term: '2026秋', description: '', createdAt: now })
        .run()
      database.db
        .insert(sources)
        .values([
          {
            id: 'src-1',
            courseId: 'course-pchem',
            kind: 'slides',
            title: '多组分热力学课件',
            originalFilename: 'ch4.pdf',
            contentHash: 'hash-ch4',
            assetRelPath: 'assets/ch4.pdf',
            mimeType: 'application/pdf',
            pageCount: 12,
            durationSec: 0,
            puaWarning: false,
            status: 'ready',
            progressMessage: 'ok',
            errorMessage: '',
            createdAt: now,
          },
          {
            id: 'src-aud',
            courseId: 'course-pchem',
            kind: 'audio',
            title: '课堂录音',
            originalFilename: 'lec.m4a',
            contentHash: 'hash-aud',
            assetRelPath: 'assets/lec.m4a',
            mimeType: 'audio/mp4',
            pageCount: 0,
            durationSec: 300,
            puaWarning: false,
            status: 'ready',
            progressMessage: 'ok',
            errorMessage: '',
            createdAt: now,
          },
        ])
        .run()
      database.db
        .insert(courseNodes)
        .values({
          id: 'node-pm',
          courseId: 'course-pchem',
          sourceId: 'src-1',
          parentId: null,
          orderIndex: 1,
          level: 1,
          kind: 'chapter',
          title: '偏摩尔量与化学势',
          summary: '',
          keyFormulasJson: '[]',
          prerequisitesJson: '[]',
          pageStart: 1,
          pageEnd: 12,
          timeStartSec: null,
          timeEndSec: null,
        })
        .run()
      database.db
        .insert(evidenceUnits)
        .values({
          id: 'ev-1',
          courseId: 'course-pchem',
          sourceId: 'src-1',
          nodeId: 'node-pm',
          kind: 'pdf_page',
          title: '偏摩尔量定义',
          pageNumber: 2,
          timeStartSec: null,
          timeEndSec: null,
          markdownText: 'Z_B = (∂Z/∂n_B)_{T,p,n_C}',
          visualDescription: '',
          rawNativeText: '',
          hasPuaChars: false,
          imageRelPath: null,
          generatorModel: 'test',
        })
        .run()

      const gateway = new MagpieGateway(() => ({
        ...defaultGatewaySettingsFromEnv(),
        baseUrl: `http://127.0.0.1:${port}/v1`,
      }))

      const generated = await generateStudyNote({
        database,
        gateway,
        courseId: 'course-pchem',
        mode: 'review',
        scopeNodeIds: ['node-pm'],
      })

      expect(generated.modules).toHaveLength(2)
      expect(generated.modules[0]?.rows[0]?.noteMarkdown).toContain('[多组分热力学课件 P2](#cite:page:src-1:2)')
      expect(generated.modules[0]?.rows[0]?.noteMarkdown).not.toContain('999')
      expect(generated.modules[1]?.rows[0]?.noteMarkdown).toContain('#cite:media:src-aud:10-40')

      const listed = listStudyNotes(database, 'course-pchem')
      expect(listed).toHaveLength(1)
      expect(listed[0]?.moduleCount).toBe(2)

      const fetched = getStudyNote(database, generated.id)
      expect(fetched?.title).toBe('多组分系统与化学平衡复习讲义')

      const exported = exportStudyNoteToTypst(generated, '物理化学')
      expect(exported.cornellTyp).toContain('#let body-font = "霞鶩文楷"')
      expect(exported.cornellTyp).toContain('#let cue-font = "Hannotate SC"')
      expect(exported.cornellTyp).toContain('#let aside-font = "Long Cang"')
      expect(exported.cornellTyp).toContain(
        'text(font: (cue-font, "PingFang SC"), size: 14pt, weight: "bold", fill: red-pen, number)',
      )
      expect(exported.cornellTyp).toContain('#let wave(body)')
      expect(exported.cornellTyp).toContain('#let dline(body)')
      expect(exported.cornellTyp).toContain('#let stress(body)')
      expect(exported.cornellTyp).toContain('#let ring(body)')
      expect(exported.cornellTyp).toContain('#let pitfall(body)')
      expect(exported.cornellTyp).toContain('#let module(number, title, subtitle, rows)')

      expect(exported.noteTyp).toContain('#dline[等温、等压、其他组分不变]')
      expect(exported.noteTyp).toContain('#stress[缺一不可]')
      expect(exported.noteTyp).toContain('#aside[')
      expect(exported.noteTyp).toContain('#pitfall[')
      expect(exported.noteTyp).not.toContain('多组分热力学课件 P2')
      expect(exported.noteTyp).toContain('#module("02", "综合自测"')
      expect(exported.noteTyp).toContain('#module("03", "综合自测 · 参考答案"')
      expect(exported.noteTyp).toContain('#uline[不能]')
      expect(exported.combinedTyp).toContain('#show: setup')

      const withCitations = exportStudyNoteToTypst(generated, '物理化学', { includeCitations: true })
      expect(withCitations.noteTyp).toContain('多组分热力学课件 P2')

      expect(deleteStudyNote(database, generated.id)).toBe(true)
      expect(listStudyNotes(database, 'course-pchem')).toHaveLength(0)
    } finally {
      database.close()
    }
  })

  it('converts complex thermodynamic LaTeX and multi-line blocks and compiles a valid PDF', async () => {
    const sampleNote = {
      id: 'note-pchem-math',
      courseId: 'pchem',
      nodeId: null,
      scopeNodeIds: [],
      mode: 'review' as const,
      title: '化学平衡与相平衡综合讲义',
      subtitle: '12/04 · 12/11',
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
      modules: [
        {
          id: 'm-01',
          number: '01',
          title: '化学反应等温式与平衡移动',
          subtitle: '12/04 · 化学平衡',
          kind: 'concept' as const,
          nodeId: null,
          rows: [
            {
              cueTitle: '等温式',
              cueQuestion: '如何由 $K^{\\ominus}$ 判断方向？',
              noteMarkdown: [
                ':::key',
                '$$',
                '\\Delta_{\\mathrm{r}} G_{\\mathrm{m}}^{\\ominus} = -RT \\ln K^{\\ominus}',
                '$$',
                ':::',
                '[[dline:恒温恒压且 $W_f = 0$]]，[[stress:必须]]先统一标准态 $p^{\\ominus}$。',
                '等压方程：$$\\left(\\frac{\\partial \\ln K^{\\ominus}}{\\partial T}\\right)_p = \\frac{\\Delta_{\\mathrm{r}} H_{\\mathrm{m}}^{\\ominus}}{RT^2}$$',
                '反应实例：$\\ce{Fe(s) + CO2(g) <=> FeO(s) + CO(g)}$，克拉佩龙方程 $\\frac{\\mathrm{d}p}{\\mathrm{d}T} = \\frac{\\Delta H_{\\mathrm{m}}}{T\\Delta V_{\\mathrm{m}}}$（简写 $\\frac{dp}{dT}$）。',
                ':::pitfall',
                '固溶体为单相，不按多种固体计相数。',
                ':::',
              ].join('\n'),
            },
          ],
        },
        {
          id: 'm-02',
          number: '02',
          title: '综合自测',
          subtitle: '12/04 · 12/11',
          kind: 'self_test' as const,
          nodeId: null,
          rows: [
            {
              cueTitle: '相律计算',
              cueQuestion: '求自由度',
              noteMarkdown: '饱和 $\\mathrm{NaCl}$ 溶液与过量晶体沸腾共存时，$C$ 与 $F$ 为何？',
              answerMarkdown: "$S = 2, R = 0, R' = 0 \\Rightarrow C = 2$；$\\Phi = 3 \\Rightarrow F = 2 - 3 + 2 = 1$。",
            },
          ],
        },
      ],
    }

    const exported = exportStudyNoteToTypst(sampleNote, '物理化学')
    expect(exported.noteTyp).toContain('R T ln K^(minus.o)')
    expect(exported.noteTyp).toContain('(dif p) / (dif T)')
    expect(exported.noteTyp).toContain('(d p) / (d T)')
    expect(exported.noteTyp).not.toContain('\\\\\n')
    expect(exported.noteTyp).not.toContain('\\frac')

    const pdf = await compileStudyNoteToPdf(sampleNote, '物理化学')
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(pdf.length).toBeGreaterThan(5000)
  })

  it('resets SSE idle timeout on active data frames and expires on keepalive-only stalls', async () => {
    let mode: 'stream' | 'keepalive' = 'stream'
    const timers = new Set<ReturnType<typeof setInterval>>()
    const stopTimer = (timer: ReturnType<typeof setInterval>) => {
      clearInterval(timer)
      timers.delete(timer)
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      if (mode === 'stream') {
        const parts = ['he', 'll', 'o ', 'ok']
        let index = 0
        const timer = setInterval(() => {
          if (index < parts.length) {
            res.write(
              `data: ${JSON.stringify({
                model: 'stub-sse',
                choices: [{ delta: { content: parts[index] } }],
              })}\n\n`,
            )
            index += 1
          } else {
            stopTimer(timer)
            res.write('data: [DONE]\n\n')
            res.end()
          }
        }, 35)
        timers.add(timer)
        res.on('close', () => stopTimer(timer))
        return
      }

      res.write(': keepalive\n\n')
      const timer = setInterval(() => {
        if (!res.destroyed) {
          res.write(': keepalive\n\n')
        }
      }, 25)
      timers.add(timer)
      res.on('close', () => stopTimer(timer))
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    const gateway = new MagpieGateway(() => ({
      ...defaultGatewaySettingsFromEnv(),
      baseUrl: `http://127.0.0.1:${port}/v1`,
    }))

    try {
      const streamed = await gateway.streamChatCompletion({
        model: 'stub-sse',
        messages: [{ role: 'user', content: 'ping' }],
        timeoutMs: 70,
        onDelta: () => {},
      })
      expect(streamed.fullContent).toBe('hello ok')

      mode = 'keepalive'
      await expect(
        gateway.streamChatCompletion({
          model: 'stub-sse',
          messages: [{ role: 'user', content: 'ping' }],
          timeoutMs: 70,
          onDelta: () => {},
        }),
      ).rejects.toThrow(/Gateway SSE idle timeout/)
    } finally {
      for (const timer of timers) {
        clearInterval(timer)
      }
    }
  })

  it('confines Typst --root, escapes code-mode/placeholder injections, and compiles safely', async () => {
    const { readdirSync } = await import('node:fs')
    const beforeTmp = new Set(readdirSync(os.tmpdir()).filter(name => name.startsWith('unicourse-typst-')))

    await expect(
      compileTypstBundleToPdf({
        cornellTyp: '',
        noteTyp: '#read("/etc/passwd")',
      }),
    ).rejects.toThrow(/Typst PDF 编译失败/)

    await expect(
      compileTypstBundleToPdf({
        cornellTyp: '',
        noteTyp: '#read("../etc/passwd")',
      }),
    ).rejects.toThrow(/escape the project root|Typst PDF 编译失败/)

    const afterTmp = readdirSync(os.tmpdir()).filter(name => name.startsWith('unicourse-typst-'))
    expect(afterTmp.filter(name => !beforeTmp.has(name))).toEqual([])

    const hostileTemplate = renderCornellTypTemplate('Title', '] #read("/etc/passwd") [')
    expect(hostileTemplate).toContain('[\\] \\#read("\\/etc\\/passwd") \\[]')

    const adversarialNote = {
      id: 'note-adv',
      courseId: 'sec',
      nodeId: null,
      scopeNodeIds: [],
      mode: 'review' as const,
      title: '对抗测试 " ] #read("/etc/passwd")',
      subtitle: '安全测试',
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
      modules: [
        {
          id: 'm-01',
          number: '01',
          title: '注入逃逸测试',
          subtitle: 'Sub',
          kind: 'concept' as const,
          nodeId: null,
          rows: [
            {
              cueTitle: 'Test ] #read("/etc/passwd")',
              cueQuestion: '`#read("/etc/passwd")` // comment /* block */ = heading @ref $100 TYPSTMATH0END',
              noteMarkdown: [
                'Plain `#read("/etc/passwd")` and $x + #read("/etc/passwd")$ and $\\ce{#read("/etc/passwd")}$.',
                'Unclosed text runs: $$\\text{price $5}$$ and $$\\mathrm{CO\\}$$ and $$\\mathrm{A_}$$ and $x\\\\$.',
                'Literal placeholders: TYPSTMATH0END TYPSTBOLD0END TYPSTMACRO0END TYPSTDISPMATH0END.',
                'Comment in line // ] #read("/etc/passwd")',
                '| Header |',
                '| --- |',
              ].join('\n\n'),
            },
          ],
        },
      ],
    }

    const exported = exportStudyNoteToTypst(adversarialNote, '安全课程')
    expect(exported.noteTyp).toContain('\\#read(')
    expect(exported.noteTyp).toContain('TYPSTMATH0END')

    const pdf = await compileStudyNoteToPdf(adversarialNote, '安全课程')
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
  })

  it('neutralizes dotted math evaluations, unbalanced braces, TYPSTSLOT literals, oversized PDFs, and note deletion status', async () => {
    const wave2Note = {
      id: 'note-w2',
      courseId: 'sec',
      nodeId: null,
      scopeNodeIds: [],
      mode: 'preview' as const,
      title: 'Wave 2 Typst 回归',
      subtitle: '安全边界',
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:00:00Z',
      modules: [
        {
          id: 'm-01',
          number: '01',
          title: 'Dotted Calls & Slots',
          subtitle: 'Sub',
          kind: 'concept' as const,
          nodeId: null,
          rows: [
            {
              cueTitle: 'Slots & Code',
              cueQuestion: 'TYPSTSLOT0END `a + b` $c + d$',
              noteMarkdown: [
                'Dotted:',
                '$std.read(\\text{notes.typ}) + std.eval("x")$',
                'cmd:',
                '$\\std.read(\\text{notes.typ})$',
                'braces: $' + '{x$ + $x}$',
                '`inline` + TYPSTSLOT0END',
              ].join(' '),
            },
          ],
        },
      ],
    }

    const bundle = exportStudyNoteTypstBundle(wave2Note, '安全课程')
    expect('combinedTyp' in bundle).toBe(false)
    expect(bundle.noteTyp).not.toMatch(/std\s*\.\s*read\s*\(/)
    expect(bundle.noteTyp).not.toMatch(/std\s*\.\s*eval\s*\(/)
    expect(bundle.noteTyp).toContain('TYPSTSLOT0END')

    const longSlotToken = `TYPSTSLOT${'X'.repeat(20_000)}`
    const convertedLongSlot = convertNoteMarkdownToTypst(`${longSlotToken} \`code\` $a + b$`, false)
    expect(convertedLongSlot).toContain(longSlotToken)
    expect(convertedLongSlot).toContain('#raw("code")')
    expect(convertedLongSlot).toContain('$a + b$')

    const pdf = await compileStudyNoteToPdf(wave2Note, '安全课程')
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')

    const binDir = makeTempDir('unicourse-fake-typst-')
    const fakeTypst = path.join(binDir, 'fake-typst.mjs')
    writeFileSync(
      fakeTypst,
      [
        '#!/usr/bin/env node',
        'import { writeFileSync, truncateSync } from "node:fs"',
        'const outFile = process.argv[process.argv.length - 1]',
        'writeFileSync(outFile, "%PDF-1.7\\n")',
        'truncateSync(outFile, 67_108_865)',
      ].join('\n'),
    )
    chmodSync(fakeTypst, 0o755)
    const beforeTmp = new Set(readdirSync(os.tmpdir()).filter(name => name.startsWith('unicourse-typst-')))
    await expect(compileTypstBundleToPdf({ cornellTyp: '', noteTyp: '' }, { typstBin: fakeTypst })).rejects.toThrow(
      /超出大小限制/,
    )
    const afterTmp = readdirSync(os.tmpdir()).filter(name => name.startsWith('unicourse-typst-'))
    expect(afterTmp.filter(name => !beforeTmp.has(name))).toEqual([])

    const dir = makeTempDir('unicourse-notes-del-')
    const database = openAppDatabase(dir)
    expect(deleteStudyNote(database, 'nonexistent')).toBe(false)
    database.db.insert(courses).values({ id: 'c-del', name: '物理', term: '', createdAt: '2026-01-01T00:00:00Z' }).run()
    database.db
      .insert(studyNotes)
      .values({
        id: 'sn-1',
        courseId: 'c-del',
        nodeId: null,
        scopeNodeIdsJson: '[]',
        mode: 'review',
        title: 'Title',
        subtitle: '',
        modulesJson: '[]',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      })
      .run()
    expect(deleteStudyNote(database, 'sn-1')).toBe(true)
    expect(deleteStudyNote(database, 'sn-1')).toBe(false)
  })

  it('caps oversized study note generation prompts at 180_000 UTF-16 code units with complete priority-packed entries', async () => {
    const dir = makeTempDir('unicourse-notes-budget-')
    const database = openAppDatabase(dir)
    const now = new Date().toISOString()
    let capturedSystemPrompt = ''
    let capturedUserPayloadText = ''

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>
        }
        capturedSystemPrompt = typeof body.messages[0]?.content === 'string' ? body.messages[0].content : ''
        const userContent = body.messages[1]?.content
        capturedUserPayloadText = Array.isArray(userContent) ? (userContent[0]?.text ?? '') : ''
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.write(
          `data: ${JSON.stringify({
            model: 'stub-reasoning',
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    title: '超长课程讲义',
                    subtitle: '预算测试',
                    modules: [
                      {
                        number: '01',
                        title: '总览',
                        subtitle: '第一章',
                        kind: 'concept',
                        nodeId: 'node-big-1',
                        rows: [
                          {
                            cueTitle: '核心',
                            cueQuestion: '主线是什么？',
                            noteMarkdown: '按预算裁剪后的重点内容。',
                          },
                        ],
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    try {
      database.db
        .insert(courses)
        .values({ id: 'course-big', name: '大型课程', term: '2026秋', description: '', createdAt: now })
        .run()
      database.db
        .insert(sources)
        .values({
          id: 'src-big',
          courseId: 'course-big',
          kind: 'slides',
          title: '大型课件',
          originalFilename: 'big.pdf',
          contentHash: 'hash-big',
          assetRelPath: 'assets/big.pdf',
          mimeType: 'application/pdf',
          pageCount: 220,
          durationSec: 0,
          puaWarning: false,
          status: 'ready',
          progressMessage: 'ok',
          errorMessage: '',
          createdAt: now,
        })
        .run()
      database.db
        .insert(courseNodes)
        .values({
          id: 'node-big-1',
          courseId: 'course-big',
          sourceId: 'src-big',
          parentId: null,
          orderIndex: 1,
          level: 1,
          kind: 'chapter',
          title: '第一章',
          summary: '重点章节摘要',
          keyFormulasJson: '[]',
          prerequisitesJson: '[]',
          pageStart: 1,
          pageEnd: 220,
          timeStartSec: null,
          timeEndSec: null,
        })
        .run()

      const bigEvidenceRows = Array.from({ length: 120 }, (_, idx) => ({
        id: `ev-big-${idx + 1}`,
        courseId: 'course-big',
        sourceId: 'src-big',
        nodeId: 'node-big-1',
        kind: 'pdf_page',
        title: `第 ${idx + 1} 页`,
        pageNumber: idx + 1,
        timeStartSec: null,
        timeEndSec: null,
        markdownText: '字'.repeat(1200),
        visualDescription: '图'.repeat(400),
        rawNativeText: '',
        hasPuaChars: false,
        imageRelPath: null,
        generatorModel: 'test',
      }))
      const bigMediaRows = Array.from({ length: 72 }, (_, idx) => ({
        id: `ev-media-${idx + 1}`,
        courseId: 'course-big',
        sourceId: 'src-big',
        nodeId: 'node-big-1',
        kind: 'media_segment',
        title: `片段 ${idx + 1}`,
        pageNumber: null,
        timeStartSec: idx * 30,
        timeEndSec: (idx + 1) * 30,
        markdownText: '讲'.repeat(600),
        visualDescription: '',
        rawNativeText: '',
        hasPuaChars: false,
        imageRelPath: null,
        generatorModel: 'test',
      }))
      const noteBlockRows = Array.from({ length: 96 }, (_, idx) => ({
        id: `ev-note-${idx + 1}`,
        courseId: 'course-big',
        sourceId: 'src-big',
        nodeId: 'node-big-1',
        kind: 'note_block',
        title: `笔记 ${idx + 1}`,
        pageNumber: idx + 1,
        timeStartSec: null,
        timeEndSec: null,
        markdownText: '笔'.repeat(1200),
        visualDescription: '注'.repeat(400),
        rawNativeText: '',
        hasPuaChars: false,
        imageRelPath: null,
        generatorModel: 'test',
      }))
      database.db
        .insert(evidenceUnits)
        .values([...bigEvidenceRows, ...bigMediaRows, ...noteBlockRows])
        .run()

      const gateway = new MagpieGateway(() => ({
        ...defaultGatewaySettingsFromEnv(),
        baseUrl: `http://127.0.0.1:${port}/v1`,
      }))

      await generateStudyNote({
        database,
        gateway,
        courseId: 'course-big',
        mode: 'review',
        focusNote: '核'.repeat(500),
      })

      expect(capturedSystemPrompt.length + capturedUserPayloadText.length).toBeLessThanOrEqual(180_000)
      const parsedPayload = JSON.parse(capturedUserPayloadText) as {
        nodes: Array<{ nodeId: string }>
        evidencePages: Array<{ pageNumber: number; markdownText: string; visualDescription: string }>
        mediaSegments: Array<{ title: string }>
      }
      expect(parsedPayload.nodes.map(n => n.nodeId)).toEqual(['node-big-1'])
      expect(parsedPayload.evidencePages.length).toBeGreaterThan(0)
      expect(parsedPayload.evidencePages.length).toBeLessThan(216)
      expect(
        parsedPayload.evidencePages.every(p => p.markdownText.length === 900 && p.visualDescription.length === 300),
      ).toBe(true)
      expect(parsedPayload.mediaSegments.length).toBeLessThan(72)

      await generateStudyNote({
        database,
        gateway,
        courseId: 'course-big',
        mode: 'review',
        focusNote: '聚'.repeat(185_000),
      })
      expect(capturedSystemPrompt.length + capturedUserPayloadText.length).toBeLessThanOrEqual(180_000)
      const oversizedFocusPayload = JSON.parse(capturedUserPayloadText) as {
        focusNote: string
        nodes: unknown[]
      }
      expect(oversizedFocusPayload.focusNote.length).toBeGreaterThan(0)
      expect(oversizedFocusPayload.nodes).toHaveLength(0)

      const exactFitLen = oversizedFocusPayload.focusNote.length
      await generateStudyNote({
        database,
        gateway,
        courseId: 'course-big',
        mode: 'review',
        focusNote: `${'聚'.repeat(exactFitLen - 1)}😀${'尾'.repeat(5_000)}`,
      })
      expect(capturedSystemPrompt.length + capturedUserPayloadText.length).toBeLessThanOrEqual(180_000)
      const surrogatePayload = JSON.parse(capturedUserPayloadText) as { focusNote: string }
      expect(surrogatePayload.focusNote).toBe('聚'.repeat(exactFitLen - 1))
      expect(surrogatePayload.focusNote).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      )
    } finally {
      database.close()
    }
  })

  it('sends a static system prompt and course cacheKey when generating study notes', async () => {
    const dir = makeTempDir('unicourse-notes-cache-')
    const database = openAppDatabase(dir)
    const now = new Date().toISOString()
    const capturedRequests: Array<{
      sessionId: string | undefined
      promptCacheKey: string | undefined
      systemContent: string
      userText: string
    }> = []

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          prompt_cache_key?: string
          messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>
        }
        const userContent = body.messages[1]?.content
        capturedRequests.push({
          sessionId: typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'] : undefined,
          promptCacheKey: body.prompt_cache_key,
          systemContent: typeof body.messages[0]?.content === 'string' ? body.messages[0].content : '',
          userText: Array.isArray(userContent) ? (userContent[0]?.text ?? '') : '',
        })
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.write(
          `data: ${JSON.stringify({
            model: 'stub-reasoning',
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    title: '讲义',
                    subtitle: '测试',
                    modules: [
                      {
                        number: '01',
                        title: '模块',
                        subtitle: '子标题',
                        kind: 'concept',
                        nodeId: null,
                        rows: [{ cueTitle: '要点', cueQuestion: '是什么？', noteMarkdown: '内容。' }],
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    try {
      database.db
        .insert(courses)
        .values([
          { id: 'c-alpha', name: '量子力学', term: '2026秋', description: '', createdAt: now },
          { id: 'c-beta', name: '热力学', term: '2026春', description: '', createdAt: now },
        ])
        .run()

      const gateway = new MagpieGateway(() => ({
        ...defaultGatewaySettingsFromEnv(),
        baseUrl: `http://127.0.0.1:${port}/v1`,
      }))

      await generateStudyNote({
        database,
        gateway,
        courseId: 'c-alpha',
        mode: 'preview',
        focusNote: '薛定谔方程',
      })
      await generateStudyNote({
        database,
        gateway,
        courseId: 'c-beta',
        mode: 'review',
        focusNote: '熵增原理',
      })

      expect(capturedRequests).toHaveLength(2)
      const [reqA, reqB] = capturedRequests
      expect(reqA?.sessionId).toBe('unicourse:notes:c-alpha')
      expect(reqA?.promptCacheKey).toBe('unicourse:notes:c-alpha')
      expect(reqB?.sessionId).toBe('unicourse:notes:c-beta')
      expect(reqB?.promptCacheKey).toBe('unicourse:notes:c-beta')
      expect(reqA?.systemContent.length).toBeGreaterThan(0)
      expect(reqA?.systemContent).toBe(reqB?.systemContent)
      expect(reqA?.systemContent).not.toContain('量子力学')
      expect(reqA?.systemContent).not.toContain('薛定谔方程')
      expect(JSON.parse(reqA?.userText ?? '{}')).toMatchObject({
        course: { name: '量子力学' },
        mode: 'preview',
        focusNote: '薛定谔方程',
      })
      expect(JSON.parse(reqB?.userText ?? '{}')).toMatchObject({
        course: { name: '热力学' },
        mode: 'review',
        focusNote: '熵增原理',
      })
    } finally {
      database.close()
    }
  })
})
