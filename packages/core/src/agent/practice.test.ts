import { Buffer } from 'node:buffer'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  defaultGatewaySettingsFromEnv,
  extractAndValidateCitations,
  generateStudyPlan,
  generateTargetedProblem,
  gradePracticeAttempt,
  knowledgeMastery,
  MagpieGateway,
  verifyMathWithJs,
  verifyMathWithJsAsync,
  weaknessLedger,
} from '../index.ts'
import { createTestResources, seedCourse, seedCourseNode, seedProblem, seedSource } from '../test-helpers.ts'

const resources = createTestResources()

afterEach(() => {
  vi.restoreAllMocks()
  resources.cleanup()
})

describe('citation validator, math sandbox, and targeted practice', () => {
  it('retains valid page/problem/media citations and strips out-of-range or unknown citations', () => {
    const { database } = resources.openTestDb('unicourse-cites-')

    seedCourse(database, { id: 'course-c', name: '材力' })
    seedSource(database, {
      id: 'pdf-1',
      courseId: 'course-c',
      kind: 'slides',
      title: '第8章课件',
      originalFilename: 'ch8.pdf',
      pageCount: 10,
    })
    seedSource(database, {
      id: 'aud-1',
      courseId: 'course-c',
      kind: 'audio',
      title: '第8章录音',
      originalFilename: 'ch8.mp3',
      durationSec: 120,
    })
    seedProblem(database, {
      id: 'prob-1',
      courseId: 'course-c',
      sourceId: 'pdf-1',
      problemCode: '8-7',
      stemMarkdown: '求主应力',
      pageNumber: 3,
    })

    const raw = [
      '参见讲义 [[cite:page:pdf-1:4]] 与越界页 [[cite:page:pdf-1:99]]。',
      '未知来源 [[cite:page:missing:2]]，有效题 [[cite:problem:prob-1]]，假题 [[cite:problem:fake]]。',
      '有效音频 [[cite:media:aud-1:15-45]]，越界音频 [[cite:media:aud-1:150-200]]。',
    ].join('\n')

    const res = extractAndValidateCitations(database, 'course-c', raw)
    expect(res.citations).toHaveLength(3)
    expect(res.citations.map(c => c.kind)).toEqual(['page', 'problem', 'media'])
    expect(res.cleanMarkdown).toContain('[第8章课件 P4](#cite:page:pdf-1:4)')
    expect(res.cleanMarkdown).toContain('[习题 8-7](#cite:problem:prob-1)')
    expect(res.cleanMarkdown).toContain('[第8章录音 00:15-00:45](#cite:media:aud-1:15-45)')
    expect(res.cleanMarkdown).not.toContain('99')
    expect(res.cleanMarkdown).not.toContain('missing')
    expect(res.cleanMarkdown).not.toContain('fake')
    expect(res.cleanMarkdown).not.toContain('150')
  })

  it('verifies correct plane stress formulas, rejects wrong answers, and times out infinite loops', () => {
    const validRes = verifyMathWithJs(`
      const sx = 40, sy = 20, tx = 30
      const avg = (sx + sy) / 2
      const r = Math.hypot((sx - sy) / 2, tx)
      const sigma1 = avg + r
      const sigma3 = avg - r
      const alpha0 = radToDeg(0.5 * Math.atan2(-2 * tx, sx - sy))
      assertClose(sigma1, 61.62, 0.05, 'sigma1')
      assertClose(sigma3, -1.62, 0.05, 'sigma3')
      record('alpha0', Number(alpha0.toFixed(2)))
    `)
    expect(validRes.passed).toBe(true)
    expect(validRes.computed['alpha0']).toBeCloseTo(-35.78, 1)

    const wrongRes = verifyMathWithJs(`
      const wrongSigma1 = 40 + 20
      assertClose(wrongSigma1, 69.7, 0.1, 'sigma1')
    `)
    expect(wrongRes.passed).toBe(false)
    expect(wrongRes.error).toContain('mismatch')

    const timeoutRes = verifyMathWithJs('while (true) {}', { timeoutMs: 120 })
    expect(timeoutRes.passed).toBe(false)
    expect(timeoutRes.error).toBeDefined()
  })

  it('blocks RCE constructor escapes, syntax breakouts, prototype pollution, getter hangs, and heap OOM', async () => {
    const escapeAttempts = [
      "return this.constructor.constructor('return process')()",
      "return record.constructor('return globalThis')()",
      "return Object.constructor('return process')()",
      "return assert.constructor('return process')()",
      "return assertClose.constructor('return process')()",
      "return degToRad.constructor('return process')()",
      "return Array.constructor('return process')()",
      "return Number.constructor('return process')()",
      "return JSON.constructor('return process')()",
      'return typeof process === "undefined" ? assert(false, "no-process") : process',
      '})(); return 1',
      "return import('node:fs')",
      'try { Error.prepareStackTrace = (_e, stack) => stack.map(c => c.getFunction()) } catch {} const e = new Error("x"); return typeof e.stack === "string" ? assert(false, "blocked-stack") : e.stack',
      'throw { get message() { while (true) {} } }',
    ]

    for (const payload of escapeAttempts) {
      const res = verifyMathWithJs(payload)
      expect(res.passed, payload).toBe(false)
    }

    const protoRes = verifyMathWithJs(`
      try { Object.prototype.polluted = 'yes' } catch {}
      record('__proto__', { polluted: true })
      record('safe', 42)
      return JSON.parse('{"__proto__":{"polluted":true},"ok":1}')
    `)
    expect(protoRes.passed).toBe(true)
    expect(protoRes.computed['safe']).toBe(42)
    expect(protoRes.computed['ok']).toBe(1)
    expect(Object.getPrototypeOf(protoRes.computed)).toBe(Object.prototype)
    expect('polluted' in ({} as Record<string, unknown>)).toBe(false)
    expect(protoRes.computed['polluted']).toBeUndefined()

    const getterHang = await verifyMathWithJsAsync('return { get x() { while (true) {} } }', { timeoutMs: 100 })
    expect(getterHang.passed).toBe(false)

    const errorMessageHang = await verifyMathWithJsAsync('throw { get message() { while (true) {} } }', {
      timeoutMs: 100,
    })
    expect(errorMessageHang.passed).toBe(false)

    await expect(
      verifyMathWithJsAsync('while (true) {}', {
        timeoutMs: 5000,
        signal: AbortSignal.abort(new Error('sandbox aborted')),
      }),
    ).rejects.toThrow(/sandbox aborted/)

    const oomRes = await verifyMathWithJsAsync(
      'const arr = []; while (true) { arr.push(new Array(100000).fill(1)); }',
      { timeoutMs: 1000 },
    )
    expect(oomRes.passed).toBe(false)
  })

  it('rejects cross-course weakness/node references and ignores unsafe crop paths', async () => {
    const { database } = resources.openTestDb('unicourse-practice-sec-')
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'unicourse-outside-'))
    const outsidePng = path.join(outsideDir, 'secret.png')
    writeFileSync(outsidePng, 'not-a-real-png')

    try {
      seedCourse(database, { id: 'course-a', name: 'Course A' })
      seedCourse(database, { id: 'course-b', name: 'Course B' })
      seedCourseNode(database, { id: 'node-b', courseId: 'course-b', title: 'Other Course Node' })
      database.db
        .insert(weaknessLedger)
        .values({
          id: 'weak-b',
          courseId: 'course-b',
          nodeId: 'node-b',
          title: 'Other Weakness',
          errorPattern: 'err',
          severity: 2,
          attemptCount: 1,
          resolvedAt: null,
          updatedAt: '2026-01-01T00:00:00Z',
        })
        .run()
      seedProblem(database, {
        id: 'prob-a',
        courseId: 'course-a',
        problemCode: '1-1',
        stemMarkdown: 'Test stem',
        cropImageRelPath: path.relative(database.dataDir, outsidePng),
      })

      const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())

      await expect(
        generateTargetedProblem({ database, gateway, courseId: 'course-a', weaknessId: 'weak-b' }),
      ).rejects.toThrow(/Weakness not found in course/)

      await expect(
        generateTargetedProblem({ database, gateway, courseId: 'course-a', nodeId: 'node-b' }),
      ).rejects.toThrow(/Course node not found in course/)

      const spy = vi.spyOn(gateway, 'chatCompletionJson').mockResolvedValueOnce({
        modelUsed: 'mock-reasoning',
        data: {
          verdict: 'correct',
          feedbackMarkdown: 'ok',
          cleanSolutionMarkdown: '',
          detectedWeaknesses: [],
        },
      })
      const graded = await gradePracticeAttempt({
        database,
        gateway,
        courseId: 'course-a',
        problemId: 'prob-a',
        userAnswerText: '42',
      })
      expect(graded.verdict).toBe('correct')
      const sentMessages = spy.mock.calls[0]?.[0].messages ?? []
      expect(sentMessages[0]?.role).toBe('system')
      expect(
        sentMessages.some(
          message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'),
        ),
      ).toBe(false)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('generates non-numeric language drills when requiresNumericVerification is false', async () => {
    const { database } = resources.openTestDb('unicourse-nonnum-')

    seedCourse(database, { id: 'cet6', name: '大学英语六级' })
    seedCourseNode(database, {
      id: 'n-trans',
      courseId: 'cet6',
      title: '一、传统文化翻译',
      summary: '历史文化遗产句型与时态衔接',
      keyFormulasJson: JSON.stringify(['XX originated in...']),
      pageStart: 1,
      pageEnd: 3,
    })

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'chatCompletionJson').mockResolvedValueOnce({
      modelUsed: 'mock-claude',
      data: {
        problemCode: 'AI-1',
        stemMarkdown: '请将“中国灯笼最早起源于 1800 多年前的西汉时期”译为地道英语。',
        visualDescription: '',
        answerMarkdown: 'Chinese lanterns first originated in the Western Han Dynasty more than 1,800 years ago.',
        solutionMarkdown: '注意 `originate in` 搭配一般过去时，年份用数字加逗号分隔。',
        requiresNumericVerification: false,
        verificationCode: '',
      },
    })
    vi.spyOn(gateway, 'embedTexts').mockResolvedValueOnce({
      modelUsed: 'stub-embed',
      vectors: [[1, 0, 0, 0]],
    })

    const result = await generateTargetedProblem({
      database,
      gateway,
      courseId: 'cet6',
      nodeId: 'n-trans',
    })
    expect(result.problem.origin).toBe('ai_generated')
    expect(result.problem.verificationCode).toBe('')
    expect(result.verificationComputed).toEqual({})
  })

  it('grades practice attempts, deduplicates open weaknesses, and updates node mastery', async () => {
    const { database } = resources.openTestDb('unicourse-grade-')

    seedCourse(database, { id: 'c-mech', name: '材料力学' })
    seedCourseNode(database, { id: 'n-stress', courseId: 'c-mech', title: '应力状态' })
    seedProblem(database, {
      id: 'prob-stress-1',
      courseId: 'c-mech',
      nodeIdsJson: JSON.stringify(['n-stress']),
      problemCode: '8-7',
      stemMarkdown: '求平面应力单元体主应力',
    })

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'chatCompletionJson')
      .mockResolvedValueOnce({
        modelUsed: 'mock-reasoning',
        data: {
          verdict: 'wrong',
          feedbackMarkdown: '正负号判断有误',
          cleanSolutionMarkdown: '标准解：$\\sigma_1 = 50\\text{ MPa}$',
          detectedWeaknesses: [
            {
              title: '切应力正负号混淆',
              errorPattern: '顺时针微元误判为正',
              severity: 2,
              nodeId: 'n-stress',
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        modelUsed: 'mock-reasoning',
        data: {
          verdict: 'correct',
          feedbackMarkdown: '推导与数值均正确',
          cleanSolutionMarkdown: '',
          detectedWeaknesses: [
            {
              title: '切应力正负号混淆',
              errorPattern: '仍需留意剪应力方向约定',
              severity: 3,
              nodeId: null,
            },
          ],
        },
      })

    const firstGrade = await gradePracticeAttempt({
      database,
      gateway,
      courseId: 'c-mech',
      problemId: 'prob-stress-1',
      userAnswerText: 'sigma1 = -50 MPa',
    })
    expect(firstGrade.verdict).toBe('wrong')
    expect(firstGrade.detectedWeaknesses).toHaveLength(1)
    expect(firstGrade.detectedWeaknesses[0]?.attemptCount).toBe(1)

    const secondGrade = await gradePracticeAttempt({
      database,
      gateway,
      courseId: 'c-mech',
      problemId: 'prob-stress-1',
      userAnswerText: 'sigma1 = 50 MPa',
    })
    expect(secondGrade.verdict).toBe('correct')

    const ledgerRows = database.db.select().from(weaknessLedger).where(eq(weaknessLedger.courseId, 'c-mech')).all()
    expect(ledgerRows).toHaveLength(1)
    expect(ledgerRows[0]?.attemptCount).toBe(2)
    expect(ledgerRows[0]?.severity).toBe(3)

    const mastery = database.db.select().from(knowledgeMastery).where(eq(knowledgeMastery.courseId, 'c-mech')).get()
    expect(mastery?.attemptCount).toBe(2)
    expect(mastery?.accuracyScore).toBeCloseTo(0.5, 5)
    expect(mastery?.status).toBe('shaky')
  })

  it('rejects spoofed image bytes, cleans failed attempt uploads, and clamps planner media bounds atomically', async () => {
    const { database } = resources.openTestDb('unicourse-practice-w2-')
    seedCourse(database, { id: 'c-w2', name: '结构力学' })
    seedSource(database, {
      id: 'aud-w2',
      courseId: 'c-w2',
      kind: 'audio',
      title: '第1讲录音',
      durationSec: 100,
    })
    seedCourseNode(database, { id: 'n-w2', courseId: 'c-w2', sourceId: 'aud-w2', title: '静定结构' })
    seedProblem(database, {
      id: 'p-w2',
      courseId: 'c-w2',
      nodeIdsJson: JSON.stringify(['n-w2']),
      problemCode: '1-1',
      stemMarkdown: '求支座反力',
    })

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    const fakePngDataUrl = `data:image/png;base64,${Buffer.from('not-a-valid-png-payload').toString('base64')}`
    await expect(
      gradePracticeAttempt({
        database,
        gateway,
        courseId: 'c-w2',
        problemId: 'p-w2',
        userAnswerText: 'ans',
        userAnswerImageDataUrl: fakePngDataUrl,
      }),
    ).rejects.toThrow()

    const { default: sharp } = await import('sharp')
    const validJpegBuf = await sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer()
    await expect(
      gradePracticeAttempt({
        database,
        gateway,
        courseId: 'c-w2',
        problemId: 'p-w2',
        userAnswerText: 'ans',
        userAnswerImageDataUrl: `data:image/png;base64,${validJpegBuf.toString('base64')}`,
      }),
    ).rejects.toThrow(/Decoded user answer image does not match declared format/)

    const courseAttemptsDir = path.join(database.dataDir, 'attempts', 'c-w2')
    const leftoverAfterBadImage = existsSync(courseAttemptsDir) ? readdirSync(courseAttemptsDir) : []
    expect(leftoverAfterBadImage).toEqual([])

    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    vi.spyOn(gateway, 'chatCompletionJson').mockRejectedValueOnce(new Error('gateway failure'))
    await expect(
      gradePracticeAttempt({
        database,
        gateway,
        courseId: 'c-w2',
        problemId: 'p-w2',
        userAnswerText: 'ans',
        userAnswerImageDataUrl: `data:image/png;base64,${validPng.toString('base64')}`,
      }),
    ).rejects.toThrow(/gateway failure/)

    const leftoverAfterGatewayFail = existsSync(courseAttemptsDir) ? readdirSync(courseAttemptsDir) : []
    expect(leftoverAfterGatewayFail).toEqual([])

    vi.spyOn(gateway, 'chatCompletionJson').mockResolvedValueOnce({
      modelUsed: 'mock-reasoning',
      data: {
        title: '第1周计划',
        steps: [
          {
            stepOrder: 1,
            title: '复听音频片段',
            nodeId: 'n-w2',
            objective: '掌握受力图',
            keyFormulas: [],
            mustReadPages: [],
            mediaClips: [
              { sourceId: 'aud-w2', startSec: 120, endSec: 150, note: 'out-of-range' },
              { sourceId: 'aud-w2', startSec: 85, endSec: 150, note: 'clamped-end' },
            ],
            recommendedProblemIds: ['p-w2'],
            selfCheckPrompt: '检查平衡方程',
          },
        ],
      },
    })

    const plan = await generateStudyPlan({
      database,
      gateway,
      courseId: 'c-w2',
      mode: 'review',
    })
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]?.mediaClips).toEqual([
      {
        sourceId: 'aud-w2',
        sourceTitle: '第1讲录音',
        startSec: 85,
        endSec: 100,
        note: 'clamped-end',
      },
    ])

    await expect(
      generateStudyPlan({
        database,
        gateway,
        courseId: 'missing-course',
        mode: 'preview',
      }),
    ).rejects.toThrow(/Course not found/)
  })

  it('reuses static system prompts and cache keys across grading, problem generation retries, and planning', async () => {
    const { database } = resources.openTestDb('unicourse-cache-prefix-')
    seedCourse(database, { id: 'c-1', name: '理论力学' })
    seedCourse(database, { id: 'c-2', name: '材料力学' })
    seedCourseNode(database, { id: 'n-1', courseId: 'c-1', title: '静力学' })
    seedCourseNode(database, { id: 'n-2', courseId: 'c-2', title: '弯曲应力' })
    seedProblem(database, {
      id: 'p-1',
      courseId: 'c-1',
      nodeIdsJson: JSON.stringify(['n-1']),
      problemCode: '1-1',
      stemMarkdown: '求合力',
    })
    seedProblem(database, {
      id: 'p-2',
      courseId: 'c-2',
      nodeIdsJson: JSON.stringify(['n-2']),
      problemCode: '2-3',
      stemMarkdown: '求弯矩',
    })

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'embedTexts').mockResolvedValue({ modelUsed: 'stub-embed', vectors: [[1, 0, 0, 0]] })

    const chatJsonSpy = vi
      .spyOn(gateway, 'chatCompletionJson')
      .mockResolvedValueOnce({
        modelUsed: 'mock-reasoning',
        data: { verdict: 'correct', feedbackMarkdown: 'ok', cleanSolutionMarkdown: '', detectedWeaknesses: [] },
      })
      .mockResolvedValueOnce({
        modelUsed: 'mock-reasoning',
        data: { verdict: 'partial', feedbackMarkdown: 'check sign', cleanSolutionMarkdown: '', detectedWeaknesses: [] },
      })

    await gradePracticeAttempt({ database, gateway, courseId: 'c-1', problemId: 'p-1', userAnswerText: '10 N' })
    await gradePracticeAttempt({ database, gateway, courseId: 'c-2', problemId: 'p-2', userAnswerText: '20 kN*m' })

    const gradeCall1 = chatJsonSpy.mock.calls[0]![0]
    const gradeCall2 = chatJsonSpy.mock.calls[1]![0]
    expect(gradeCall1.cacheKey).toBe('unicourse:practice:c-1')
    expect(gradeCall2.cacheKey).toBe('unicourse:practice:c-2')
    expect(gradeCall1.messages[0]?.role).toBe('system')
    expect(typeof gradeCall1.messages[0]?.content).toBe('string')
    expect(String(gradeCall1.messages[0]?.content).length).toBeGreaterThan(0)
    expect(gradeCall1.messages[0]).toEqual(gradeCall2.messages[0])
    expect(String(gradeCall1.messages[0]?.content)).not.toContain('求合力')
    expect(String(gradeCall2.messages[0]?.content)).not.toContain('求弯矩')

    chatJsonSpy.mockReset()
    const badAttempt1 = {
      problemCode: 'AI-1',
      stemMarkdown: '已知 F = 10 N，求 2F。',
      visualDescription: '',
      answerMarkdown: '25 N',
      solutionMarkdown: '2 * 10 = 25',
      requiresNumericVerification: true,
      verificationCode: 'assertClose(2 * 10, 25, 0.1, "twoF")',
    }
    const badAttempt2 = {
      ...badAttempt1,
      answerMarkdown: '30 N',
      solutionMarkdown: '2 * 10 = 30',
      verificationCode: 'assertClose(2 * 10, 30, 0.1, "twoF")',
    }
    const validAttempt3 = {
      ...badAttempt1,
      answerMarkdown: '20 N',
      solutionMarkdown: '2 * 10 = 20',
      verificationCode: 'assertClose(2 * 10, 20, 0.1, "twoF")',
    }

    chatJsonSpy
      .mockResolvedValueOnce({ modelUsed: 'mock-reasoning', data: badAttempt1 })
      .mockResolvedValueOnce({ modelUsed: 'mock-reasoning', data: badAttempt2 })
      .mockResolvedValueOnce({ modelUsed: 'mock-reasoning', data: validAttempt3 })

    await generateTargetedProblem({ database, gateway, courseId: 'c-1', nodeId: 'n-1' })

    expect(chatJsonSpy).toHaveBeenCalledTimes(3)
    const genCall0 = chatJsonSpy.mock.calls[0]![0]
    const genCall1 = chatJsonSpy.mock.calls[1]![0]
    const genCall2 = chatJsonSpy.mock.calls[2]![0]
    expect(genCall0.cacheKey).toBe('unicourse:practice:c-1')
    expect(genCall1.cacheKey).toBe('unicourse:practice:c-1')
    expect(genCall2.cacheKey).toBe('unicourse:practice:c-1')
    expect(genCall0.messages[0]?.role).toBe('system')
    expect(String(genCall0.messages[0]?.content)).not.toContain('AI-1')
    expect(genCall0.messages).toHaveLength(2)
    expect(genCall1.messages).toHaveLength(4)
    expect(genCall2.messages).toHaveLength(6)
    expect(genCall1.messages.slice(0, 2)).toEqual(genCall0.messages)
    expect(genCall2.messages.slice(0, 4)).toEqual(genCall1.messages)
    expect(genCall1.messages[2]).toEqual({ role: 'assistant', content: JSON.stringify(badAttempt1) })
    expect(String(genCall1.messages[3]?.content)).toContain('mismatch')
    expect(genCall2.messages[4]).toEqual({ role: 'assistant', content: JSON.stringify(badAttempt2) })
    expect(String(genCall2.messages[5]?.content)).toContain('mismatch')

    chatJsonSpy.mockReset()
    const planData = { title: '学习计划', steps: [] }
    chatJsonSpy
      .mockResolvedValueOnce({ modelUsed: 'mock-reasoning', data: planData })
      .mockResolvedValueOnce({ modelUsed: 'mock-reasoning', data: planData })
      .mockResolvedValueOnce({ modelUsed: 'mock-reasoning', data: planData })

    await generateStudyPlan({ database, gateway, courseId: 'c-1', mode: 'preview' })
    await generateStudyPlan({ database, gateway, courseId: 'c-2', mode: 'preview' })
    await generateStudyPlan({ database, gateway, courseId: 'c-1', mode: 'review' })

    const planPreview1 = chatJsonSpy.mock.calls[0]![0]
    const planPreview2 = chatJsonSpy.mock.calls[1]![0]
    const planReview1 = chatJsonSpy.mock.calls[2]![0]
    expect(planPreview1.cacheKey).toBe('unicourse:planner:c-1:preview')
    expect(planPreview2.cacheKey).toBe('unicourse:planner:c-2:preview')
    expect(planReview1.cacheKey).toBe('unicourse:planner:c-1:review')
    expect(planPreview1.messages[0]?.role).toBe('system')
    expect(planPreview1.messages[0]).toEqual(planPreview2.messages[0])
    expect(planReview1.messages[0]).not.toEqual(planPreview1.messages[0])
    expect(String(planPreview1.messages[0]?.content)).not.toContain('理论力学')
    expect(JSON.parse(String(planPreview1.messages[1]?.content))).toMatchObject({
      course: { name: '理论力学' },
      mode: 'preview',
    })
  })
})
