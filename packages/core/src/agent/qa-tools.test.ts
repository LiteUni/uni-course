import type { LookupAddress } from 'node:dns'
import { Buffer } from 'node:buffer'
import dns from 'node:dns'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { and, asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  askCourseAgent,
  chatMessages,
  chatThreads,
  defaultGatewaySettingsFromEnv,
  evidenceUnits,
  ExaSearchError,
  executeQaTool,
  getQaToolDefinitions,
  MagpieGateway,
  qaToolDefinitions,
  searchExaWeb,
} from '../index.ts'
import {
  createTestResources,
  seedCourse,
  seedCourseNode,
  seedProblem,
  seedSource,
  withHttpJsonServer,
} from '../test-helpers.ts'
import {
  buildQaSystemPrompt,
  maxSkeletonNodesChars,
  maxSkeletonSourcesChars,
  selectStickyEpochStart,
} from './transcript.ts'

const resources = createTestResources()

afterEach(() => {
  vi.restoreAllMocks()
  resources.cleanup()
})

async function withExaEndpointEnv<T>(endpointUrl: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env['UNICOURSE_EXA_API_URL']
  process.env['UNICOURSE_EXA_API_URL'] = endpointUrl
  try {
    return await run()
  } finally {
    if (previous === undefined) {
      delete process.env['UNICOURSE_EXA_API_URL']
    } else {
      process.env['UNICOURSE_EXA_API_URL'] = previous
    }
  }
}

describe('exa web search integration and QA tools', () => {
  it('posts Exa search requests with x-api-key, clips highlights/text, and throws ExaSearchError on non-2xx', async () => {
    const capturedRequests: Array<{
      method: string | undefined
      apiKey: string | string[] | undefined
      accept: string | string[] | undefined
      contentType: string | string[] | undefined
      body: Record<string, unknown>
    }> = []
    let mode: 'rich' | 'minimal' | 'error' = 'rich'

    await withHttpJsonServer(
      (req, body, res) => {
        capturedRequests.push({
          method: req.method,
          apiKey: req.headers['x-api-key'],
          accept: req.headers.accept,
          contentType: req.headers['content-type'],
          body,
        })
        res.setHeader('Content-Type', 'application/json')
        if (mode === 'error') {
          res.statusCode = 429
          res.end(JSON.stringify({ error: 'rate limit exceeded' }))
          return
        }
        if (mode === 'minimal') {
          res.end(JSON.stringify({ results: [] }))
          return
        }
        res.end(
          JSON.stringify({
            results: [
              {
                title: 'Attention Is All You Need',
                url: 'https://arxiv.org/abs/1706.03762',
                publishedDate: '2017-06-12',
                author: 'Vaswani et al.',
                highlights: [
                  `  ${'h'.repeat(550)}`,
                  'second excerpt',
                  '',
                  'third excerpt',
                  'fourth excerpt',
                  'fifth excerpt',
                ],
                text: 't'.repeat(1800),
              },
              {
                title: null,
                url: 'https://example.com/fallback',
                publishedDate: null,
                author: null,
                highlights: null,
                text: null,
              },
            ],
          }),
        )
      },
      async baseUrl => {
        const hits = await searchExaWeb({
          apiKey: 'exa-secret-key',
          query: '  Transformer attention  ',
          numResults: 3,
          category: 'research paper',
          includeDomains: ['arxiv.org', ' '],
          endpointUrl: `${baseUrl}/search`,
        })

        expect(capturedRequests[0]).toEqual({
          method: 'POST',
          apiKey: 'exa-secret-key',
          accept: 'application/json',
          contentType: 'application/json',
          body: {
            query: 'Transformer attention',
            type: 'auto',
            numResults: 3,
            contents: {
              highlights: true,
              text: { maxCharacters: 2000 },
            },
            category: 'research paper',
            includeDomains: ['arxiv.org'],
          },
        })
        expect(hits).toHaveLength(2)
        expect(hits[0]?.title).toBe('Attention Is All You Need')
        expect(hits[0]?.publishedDate).toBe('2017-06-12')
        expect(hits[0]?.author).toBe('Vaswani et al.')
        expect(hits[0]?.highlights).toHaveLength(4)
        expect(hits[0]?.highlights[0]).toHaveLength(500)
        expect(hits[0]?.highlights[3]).toBe('fourth excerpt')
        expect(hits[0]?.textSnippet).toHaveLength(1600)
        expect(hits[1]).toEqual({
          title: 'https://example.com/fallback',
          url: 'https://example.com/fallback',
          highlights: [],
          textSnippet: '',
        })
        expect('publishedDate' in hits[1]!).toBe(false)
        expect('author' in hits[1]!).toBe(false)

        mode = 'minimal'
        await searchExaWeb({
          apiKey: 'exa-secret-key',
          query: 'minimal query',
          includeDomains: [],
          endpointUrl: `${baseUrl}/search`,
        })
        expect(capturedRequests[1]?.body).toEqual({
          query: 'minimal query',
          type: 'auto',
          numResults: 5,
          contents: {
            highlights: true,
            text: { maxCharacters: 2000 },
          },
        })

        mode = 'error'
        let caught: unknown
        try {
          await searchExaWeb({
            apiKey: 'exa-secret-key',
            query: 'rate limited',
            endpointUrl: `${baseUrl}/search`,
          })
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(ExaSearchError)
        expect((caught as ExaSearchError).status).toBe(429)
        expect((caught as ExaSearchError).body).toContain('rate limit exceeded')
      },
    )
  })

  it('toggles webSearch tool definition and handles executeQaTool success, missing key, and HTTP errors', async () => {
    expect(qaToolDefinitions).toHaveLength(6)
    expect(getQaToolDefinitions().map(t => t.function.name)).not.toContain('webSearch')
    expect(getQaToolDefinitions({ enableWebSearch: false })).toHaveLength(6)
    const enabledTools = getQaToolDefinitions({ enableWebSearch: true })
    expect(enabledTools).toHaveLength(7)
    expect(enabledTools.map(t => t.function.name)).toContain('webSearch')

    const { database } = resources.openTestDb('unicourse-exa-tool-')
    const gateway = new MagpieGateway(() => database.getGatewaySettings())

    const missingKeyTraces: Array<{ tool: string; summary: string }> = []
    const missingKeyRaw = await executeQaTool(
      {
        database,
        gateway,
        courseId: 'c1',
        queuedMediaParts: [],
        onTrace: step => missingKeyTraces.push(step),
      },
      'webSearch',
      JSON.stringify({ query: 'Euler buckling' }),
    )
    expect(JSON.parse(missingKeyRaw)).toEqual({
      error: '未配置 Exa API 密钥，请在设置中填写 Exa API 密钥后再使用联网检索',
    })
    expect(missingKeyTraces).toEqual([
      {
        tool: 'webSearch',
        summary: '未配置 Exa API 密钥，请在设置中填写 Exa API 密钥后再使用联网检索',
      },
    ])

    database.saveGatewaySettings({
      ...defaultGatewaySettingsFromEnv(),
      exaApiKey: 'exa-live-key',
    })

    let failUpstream = false
    const exaRequests: Array<{ apiKey: string | string[] | undefined; body: Record<string, unknown> }> = []
    await withHttpJsonServer(
      (req, body, res) => {
        exaRequests.push({ apiKey: req.headers['x-api-key'], body })
        res.setHeader('Content-Type', 'application/json')
        if (failUpstream) {
          res.statusCode = 500
          res.end('upstream error')
          return
        }
        res.end(
          JSON.stringify({
            results: [
              {
                title: 'MIT Buckling Notes',
                url: 'https://ocw.mit.edu/buckling',
                highlights: ['Critical load formula'],
                text: 'P_cr = pi^2 EI / L^2',
              },
            ],
          }),
        )
      },
      async baseUrl => {
        await withExaEndpointEnv(`${baseUrl}/search`, async () => {
          const successTraces: Array<{ tool: string; summary: string }> = []
          const okRaw = await executeQaTool(
            {
              database,
              gateway,
              courseId: 'c1',
              queuedMediaParts: [],
              onTrace: step => successTraces.push(step),
            },
            'webSearch',
            JSON.stringify({
              query: 'Euler buckling',
              numResults: 2,
              category: 'pdf',
              includeDomains: ['mit.edu'],
            }),
          )
          expect(exaRequests).toHaveLength(1)
          expect(exaRequests[0]).toEqual({
            apiKey: 'exa-live-key',
            body: {
              query: 'Euler buckling',
              type: 'auto',
              numResults: 2,
              contents: { highlights: true, text: { maxCharacters: 2000 } },
              category: 'pdf',
              includeDomains: ['mit.edu'],
            },
          })
          expect(successTraces).toEqual([
            { tool: 'webSearch', summary: 'Exa 联网检索“Euler buckling”，命中 1 条网页结果' },
          ])
          expect(JSON.parse(okRaw)).toEqual({
            query: 'Euler buckling',
            results: [
              {
                title: 'MIT Buckling Notes',
                url: 'https://ocw.mit.edu/buckling',
                highlights: ['Critical load formula'],
                textSnippet: 'P_cr = pi^2 EI / L^2',
              },
            ],
          })

          await expect(
            executeQaTool(
              {
                database,
                gateway,
                courseId: 'c1',
                queuedMediaParts: [],
                signal: AbortSignal.abort(new Error('cancelled by caller')),
              },
              'webSearch',
              JSON.stringify({ query: 'aborted query' }),
            ),
          ).rejects.toThrow(/cancelled by caller/)
          expect(exaRequests).toHaveLength(1)

          failUpstream = true
          const errorTraces: Array<{ tool: string; summary: string }> = []
          const errRaw = await executeQaTool(
            {
              database,
              gateway,
              courseId: 'c1',
              queuedMediaParts: [],
              onTrace: step => errorTraces.push(step),
            },
            'webSearch',
            JSON.stringify({ query: 'failing query' }),
          )
          const errPayload = JSON.parse(errRaw) as { error: string }
          expect(errPayload.error).toContain('500')
          expect(errorTraces[0]?.tool).toBe('webSearch')
          expect(errorTraces[0]?.summary).toContain('Exa 联网检索失败')
        })
      },
    )
  })

  it('batches inspectOriginalPages lookups and filters lookupProblems by subtree nodeIds', async () => {
    const { database } = resources.openTestDb('unicourse-tools-')
    const gateway = new MagpieGateway(() => database.getGatewaySettings())

    seedCourse(database, { id: 'c-tools', name: '材料力学' })
    seedSource(database, {
      id: 'src-slides',
      courseId: 'c-tools',
      kind: 'slides',
      title: '第8章课件',
      pageCount: 5,
    })
    seedCourseNode(database, { id: 'root-ch8', courseId: 'c-tools', sourceId: 'src-slides', title: '八、应力状态' })
    seedCourseNode(database, {
      id: 'sec-8-2',
      courseId: 'c-tools',
      sourceId: 'src-slides',
      parentId: 'root-ch8',
      level: 2,
      kind: 'section',
      title: '平面应力状态',
    })

    database.db
      .insert(evidenceUnits)
      .values([
        {
          id: 'ev-p1',
          courseId: 'c-tools',
          sourceId: 'src-slides',
          nodeId: 'root-ch8',
          kind: 'page',
          title: '第1页',
          pageNumber: 1,
          markdownText: '主应力定义',
          visualDescription: '',
          rawNativeText: '',
          hasPuaChars: false,
          generatorModel: 'test',
        },
        {
          id: 'ev-p3',
          courseId: 'c-tools',
          sourceId: 'src-slides',
          nodeId: 'sec-8-2',
          kind: 'page',
          title: '第3页',
          pageNumber: 3,
          markdownText: '莫尔圆方程',
          visualDescription: '',
          rawNativeText: '',
          hasPuaChars: true,
          generatorModel: 'test',
        },
      ])
      .run()

    seedProblem(database, {
      id: 'prob-match',
      courseId: 'c-tools',
      sourceId: 'src-slides',
      nodeIdsJson: JSON.stringify(['sec-8-2']),
      problemCode: '8-9',
      stemMarkdown: '求主应力',
    })
    seedProblem(database, {
      id: 'prob-other',
      courseId: 'c-tools',
      sourceId: 'src-slides',
      nodeIdsJson: JSON.stringify(['unrelated']),
      problemCode: '1-1',
      stemMarkdown: '绪论题',
    })

    const pagesRaw = await executeQaTool(
      { database, gateway, courseId: 'c-tools', queuedMediaParts: [] },
      'inspectOriginalPages',
      JSON.stringify({ sourceId: 'src-slides', pages: [3, 1, 2] }),
    )
    const pagesOut = JSON.parse(pagesRaw) as {
      loadedPages: Array<{ pageNumber: number; markdownText: string; hasPuaChars: boolean }>
    }
    expect(pagesOut.loadedPages).toEqual([
      { pageNumber: 3, markdownText: '莫尔圆方程', hasPuaChars: true },
      { pageNumber: 1, markdownText: '主应力定义', hasPuaChars: false },
      { pageNumber: 2, markdownText: '', hasPuaChars: false },
    ])

    const probsRaw = await executeQaTool(
      { database, gateway, courseId: 'c-tools', queuedMediaParts: [] },
      'lookupProblems',
      JSON.stringify({ nodeId: 'root-ch8' }),
    )
    const probsOut = JSON.parse(probsRaw) as Array<{ problemId: string; problemCode: string }>
    expect(probsOut.map(p => p.problemId)).toEqual(['prob-match'])
  })

  it('runs askCourseAgent roundtrip with webSearch enabled vs disabled', async () => {
    const { database } = resources.openTestDb('unicourse-exa-qa-')
    seedCourse(database, { id: 'course-web', name: '结构力学' })

    const seenExaApiKeys: Array<string | string[] | undefined> = []
    await withHttpJsonServer(
      (req, _body, res) => {
        seenExaApiKeys.push(req.headers['x-api-key'])
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            results: [
              {
                title: 'Euler-Bernoulli Overview',
                url: 'https://arxiv.org/abs/9999.00001',
                highlights: ['Thin beam assumptions'],
                text: 'Plane sections remain plane.',
              },
            ],
          }),
        )
      },
      async exaBaseUrl => {
        const magpieRequests: Array<{
          messages: Array<{ role: string; content: string | null }>
          toolNames: string[]
        }> = []
        await withHttpJsonServer(
          (_req, body, res) => {
            res.setHeader('Content-Type', 'application/json')
            const messages = body['messages'] as Array<{ role: string; content: string | null }>
            const tools = body['tools'] as Array<{ function: { name: string } }>
            const roundIndex = magpieRequests.length
            magpieRequests.push({
              messages,
              toolNames: tools.map(t => t.function.name),
            })

            if (roundIndex === 0) {
              res.end(
                JSON.stringify({
                  model: 'mock-chat',
                  choices: [
                    {
                      message: {
                        role: 'assistant',
                        content: '当前未开启联网检索，请先在「设置 -> 联网检索 (Exa)」配置密钥。',
                      },
                    },
                  ],
                }),
              )
              return
            }

            if (roundIndex === 1) {
              res.end(
                JSON.stringify({
                  model: 'mock-chat',
                  choices: [
                    {
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                          {
                            id: 'call_web_1',
                            type: 'function',
                            function: {
                              name: 'webSearch',
                              arguments: JSON.stringify({
                                query: 'Euler-Bernoulli beam theory paper',
                                category: 'research paper',
                              }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                }),
              )
              return
            }

            res.end(
              JSON.stringify({
                model: 'mock-chat',
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: '外部学术资料：[Euler-Bernoulli Overview](https://arxiv.org/abs/9999.00001)',
                    },
                  },
                ],
              }),
            )
          },
          async magpieBaseUrl => {
            await withExaEndpointEnv(`${exaBaseUrl}/search`, async () => {
              database.saveGatewaySettings({
                ...defaultGatewaySettingsFromEnv(),
                baseUrl: `${magpieBaseUrl}/v1`,
                exaApiKey: '',
              })
              const gateway = new MagpieGateway(() => database.getGatewaySettings())

              const disabledResult = await askCourseAgent({
                database,
                gateway,
                courseId: 'course-web',
                question: '请联网检索最新规范',
              })
              expect(magpieRequests[0]?.toolNames).toHaveLength(6)
              expect(magpieRequests[0]?.toolNames).not.toContain('webSearch')
              expect(magpieRequests[0]?.messages[0]?.content).toContain('设置 -> 联网检索 (Exa)')
              expect(disabledResult.trace).toEqual([])
              expect(disabledResult.markdown).toContain('设置 -> 联网检索 (Exa)')
              expect(seenExaApiKeys).toHaveLength(0)

              database.saveGatewaySettings({
                ...defaultGatewaySettingsFromEnv(),
                baseUrl: `${magpieBaseUrl}/v1`,
                exaApiKey: 'exa-qa-key',
              })

              const enabledResult = await askCourseAgent({
                database,
                gateway,
                courseId: 'course-web',
                question: '补充一篇 Euler-Bernoulli 梁外部论文',
              })
              expect(magpieRequests[1]?.toolNames).toHaveLength(7)
              expect(magpieRequests[1]?.toolNames).toContain('webSearch')
              expect(magpieRequests[1]?.messages[0]?.content).toContain('[网页标题](https://...)')
              expect(magpieRequests[2]?.messages.find(m => m.role === 'tool')?.content).toContain(
                'Euler-Bernoulli Overview',
              )
              expect(seenExaApiKeys).toEqual(['exa-qa-key'])
              expect(enabledResult.trace).toEqual([
                {
                  tool: 'webSearch',
                  summary: 'Exa 联网检索“Euler-Bernoulli beam theory paper”，命中 1 条网页结果',
                },
              ])
              expect(enabledResult.citations).toEqual([])
              expect(enabledResult.markdown).toBe(
                '外部学术资料：[Euler-Bernoulli Overview](https://arxiv.org/abs/9999.00001)',
              )
            })
          },
        )
      },
    )
  })

  it('blocks Exa SSRF targets/redirects, rejects unsafe result URLs, and redacts API keys in errors', async () => {
    await expect(
      searchExaWeb({ apiKey: 'secret-key', query: 'ssrf', endpointUrl: 'http://169.254.169.254/latest/meta-data' }),
    ).rejects.toThrow(/HTTPS|Blocked/)

    await expect(
      searchExaWeb({ apiKey: 'secret-key', query: 'ssrf', endpointUrl: 'http://example.com/search' }),
    ).rejects.toThrow(/HTTPS/)

    await expect(
      searchExaWeb({ apiKey: 'secret-key', query: 'ssrf', endpointUrl: 'file:///etc/passwd' }),
    ).rejects.toThrow(/HTTPS/)

    await expect(
      searchExaWeb({ apiKey: 'secret-key', query: 'ssrf', endpointUrl: 'https://user:pass@api.exa.ai/search' }),
    ).rejects.toThrow(/credentials/)

    await expect(
      searchExaWeb({ apiKey: 'secret-key', query: 'ssrf', endpointUrl: 'https://10.0.0.1/search' }),
    ).rejects.toThrow(/private or metadata/)

    const extraBlockedEndpoints = [
      'https://[::ffff:7f00:1]/search',
      'https://169.254.169.254./latest/meta-data',
      'https://metadata.google.internal./computeMetadata/v1/',
      'https://metadata.goog/computeMetadata/v1/',
      'https://[64:ff9b::127.0.0.1]/search',
    ]
    for (const endpointUrl of extraBlockedEndpoints) {
      await expect(searchExaWeb({ apiKey: 'secret-key', query: 'ssrf', endpointUrl })).rejects.toThrow(
        /private or metadata/,
      )
    }

    const proxyEnvKeys = [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
      'NO_PROXY',
      'no_proxy',
    ]
    const savedEnv = new Map(proxyEnvKeys.map(key => [key, process.env[key]]))
    try {
      for (const key of proxyEnvKeys) {
        delete process.env[key]
      }
      vi.spyOn(dns, 'lookup').mockImplementation((_host: string, optsOrCb: unknown, maybeCb?: unknown) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
          err: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void
        const opts = typeof optsOrCb === 'object' && optsOrCb !== null ? (optsOrCb as { all?: boolean }) : {}
        if (opts.all) {
          cb(null, [{ address: '169.254.169.254', family: 4 }])
          return
        }
        cb(null, '127.0.0.1', 4)
      })

      await expect(
        searchExaWeb({ apiKey: 'secret-key', query: 'rebind', endpointUrl: 'https://rebind.example.test/search' }),
      ).rejects.toThrow(/private or metadata/)

      process.env['HTTPS_PROXY'] = 'http://127.0.0.1:8888'
      vi.spyOn(dns.promises, 'lookup').mockResolvedValueOnce([
        { address: '169.254.169.254', family: 4 },
      ] as unknown as LookupAddress)
      await expect(
        searchExaWeb({
          apiKey: 'secret-key',
          query: 'proxy-rebind',
          endpointUrl: 'https://rebind.example.test/search',
        }),
      ).rejects.toThrow(/private or metadata/)
    } finally {
      vi.restoreAllMocks()
      for (const [key, val] of savedEnv) {
        if (val === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = val
        }
      }
    }

    let mode: 'redirect' | 'echoKey' | 'badScheme' = 'redirect'
    await withHttpJsonServer(
      (_req, _body, res) => {
        if (mode === 'redirect') {
          res.statusCode = 302
          res.setHeader('Location', 'http://169.254.169.254/latest/meta-data')
          res.end()
          return
        }
        if (mode === 'echoKey') {
          res.statusCode = 401
          res.end('invalid x-api-key exa-top-secret-token rejected')
          return
        }
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            results: [{ title: 'XSS', url: 'javascript:alert(1)' }],
          }),
        )
      },
      async baseUrl => {
        await expect(
          searchExaWeb({ apiKey: 'exa-top-secret-token', query: 'redirect', endpointUrl: `${baseUrl}/search` }),
        ).rejects.toThrow()

        mode = 'echoKey'
        await expect(
          searchExaWeb({ apiKey: 'exa-top-secret-token', query: 'leak', endpointUrl: `${baseUrl}/search` }),
        ).rejects.toThrow(/\[REDACTED\]/)

        const { database } = resources.openTestDb('unicourse-exa-redact-')
        database.saveGatewaySettings({
          ...defaultGatewaySettingsFromEnv(),
          exaApiKey: 'exa-top-secret-token',
        })
        const gateway = new MagpieGateway(() => database.getGatewaySettings())

        await withExaEndpointEnv(`${baseUrl}/search`, async () => {
          const traces: Array<{ tool: string; summary: string }> = []
          const raw = await executeQaTool(
            { database, gateway, courseId: 'c1', queuedMediaParts: [], onTrace: step => traces.push(step) },
            'webSearch',
            JSON.stringify({ query: 'leak' }),
          )
          expect(raw).not.toContain('exa-top-secret-token')
          expect(raw).toContain('[REDACTED]')
          expect(traces[0]?.summary).not.toContain('exa-top-secret-token')
        })

        mode = 'badScheme'
        await expect(
          searchExaWeb({ apiKey: 'exa-top-secret-token', query: 'xss', endpointUrl: `${baseUrl}/search` }),
        ).rejects.toThrow(/http\/https/)
      },
    )
  })

  it('confines file paths in tools, caches session images, and enforces QA thread ownership and tool bounds', async () => {
    const { database } = resources.openTestDb('unicourse-tools-sec-')
    const outsideDir = resources.makeTempDir('unicourse-outside-')
    const outsideFile = path.join(outsideDir, 'secret.png')
    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    writeFileSync(outsideFile, validPng)

    seedCourse(database, { id: 'c1', name: 'Course 1' })
    seedCourse(database, { id: 'c2', name: 'Course 2' })
    seedSource(database, {
      id: 'src-page',
      courseId: 'c1',
      kind: 'slides',
      title: 'Slides',
      pageCount: 2,
    })
    seedSource(database, {
      id: 'src-aud',
      courseId: 'c1',
      kind: 'audio',
      title: 'Audio',
      assetRelPath: '../../etc/passwd',
      durationSec: 60,
    })

    const rendersDir = path.join(database.dataDir, 'renders', 'src-page')
    mkdirSync(rendersDir, { recursive: true })
    writeFileSync(path.join(rendersDir, 'page-1.png'), validPng)
    symlinkSync(outsideFile, path.join(rendersDir, 'page-2.png'))

    database.db
      .insert(evidenceUnits)
      .values([
        {
          id: 'ev-1',
          courseId: 'c1',
          sourceId: 'src-page',
          nodeId: null,
          kind: 'pdf_page',
          title: 'P1',
          pageNumber: 1,
          markdownText: 'ok',
          visualDescription: '',
          rawNativeText: '',
          hasPuaChars: false,
          imageRelPath: 'renders/src-page/page-1.png',
          generatorModel: 'test',
        },
        {
          id: 'ev-2',
          courseId: 'c1',
          sourceId: 'src-page',
          nodeId: null,
          kind: 'pdf_page',
          title: 'P2',
          pageNumber: 2,
          markdownText: 'symlink',
          visualDescription: '',
          rawNativeText: '',
          hasPuaChars: false,
          imageRelPath: 'renders/src-page/page-2.png',
          generatorModel: 'test',
        },
      ])
      .run()

    seedProblem(database, {
      id: 'prob-trav',
      courseId: 'c1',
      problemCode: '1-1',
      stemMarkdown: 'test',
      cropImageRelPath: path.relative(database.dataDir, outsideFile),
    })

    const gateway = new MagpieGateway(() => database.getGatewaySettings())
    const imageDataUrlCache = new Map<string, string>()
    const cacheGetSpy = vi.spyOn(imageDataUrlCache, 'get')
    const cacheSetSpy = vi.spyOn(imageDataUrlCache, 'set')

    const queued1: Array<{ type: string }> = []
    await executeQaTool(
      { database, gateway, courseId: 'c1', queuedMediaParts: queued1 as never, imageDataUrlCache },
      'inspectOriginalPages',
      JSON.stringify({ sourceId: 'src-page', pages: [1, 2] }),
    )
    // Only page-1 inside dataDir is queued; symlink page-2 pointing outside dataDir is rejected
    expect(queued1.filter(part => part.type === 'image_url')).toHaveLength(1)
    expect(cacheSetSpy).toHaveBeenCalledTimes(1)

    const queued2: Array<{ type: string }> = []
    await executeQaTool(
      { database, gateway, courseId: 'c1', queuedMediaParts: queued2 as never, imageDataUrlCache },
      'inspectOriginalPages',
      JSON.stringify({ sourceId: 'src-page', pages: [1] }),
    )
    expect(queued2.filter(part => part.type === 'image_url')).toHaveLength(1)
    expect(cacheGetSpy).toHaveBeenCalledTimes(2)
    expect(cacheSetSpy).toHaveBeenCalledTimes(1)

    const audioRes = JSON.parse(
      await executeQaTool(
        { database, gateway, courseId: 'c1', queuedMediaParts: [] },
        'listenRawAudioClip',
        JSON.stringify({ sourceId: 'src-aud', startSec: 0, endSec: 10 }),
      ),
    ) as { error: string }
    expect(audioRes.error).toContain('路径无效')

    const queuedProb: Array<{ type: string }> = []
    await executeQaTool(
      { database, gateway, courseId: 'c1', queuedMediaParts: queuedProb as never },
      'lookupProblems',
      JSON.stringify({ problemCode: '1-1' }),
    )
    expect(queuedProb.filter(part => part.type === 'image_url')).toHaveLength(0)

    const oversizeArgs = JSON.stringify({ query: 'x'.repeat(70_000) })
    const oversizeRes = JSON.parse(
      await executeQaTool({ database, gateway, courseId: 'c1', queuedMediaParts: [] }, 'webSearch', oversizeArgs),
    ) as { error: string }
    expect(oversizeRes.error).toContain('exceed maximum size')

    let callRound = 0
    await withHttpJsonServer(
      (_req, body, res) => {
        res.setHeader('Content-Type', 'application/json')
        callRound += 1
        if (callRound === 1) {
          const toolCalls = Array.from({ length: 10 }, (_, idx) => ({
            id: `tc-${idx}`,
            type: 'function',
            function: { name: 'browseCourseTree', arguments: '{}' },
          }))
          res.end(
            JSON.stringify({
              model: 'mock-chat',
              choices: [{ message: { role: 'assistant', content: null, tool_calls: toolCalls } }],
            }),
          )
          return
        }
        const messages = body['messages'] as Array<{ role: string; content: string }>
        const toolMsgs = messages.filter(m => m.role === 'tool')
        const limitHits = toolMsgs.filter(m => m.content.includes('Tool call limit'))
        res.end(
          JSON.stringify({
            model: 'mock-chat',
            choices: [{ message: { role: 'assistant', content: `limitHits=${limitHits.length}` } }],
          }),
        )
      },
      async baseUrl => {
        database.saveGatewaySettings({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        })
        const first = await askCourseAgent({ database, gateway, courseId: 'c1', question: 'test cap' })
        expect(first.markdown).toBe('limitHits=2')
        expect(first.trace).toHaveLength(8)

        await expect(
          askCourseAgent({ database, gateway, courseId: 'c2', threadId: first.threadId, question: 'idor' }),
        ).rejects.toThrow(/Chat thread not found in course/)
      },
    )
  })

  it('rejects prototype tool names, enforces scopeSourceIds, caps media budget, and propagates aborts', async () => {
    const { database } = resources.openTestDb('unicourse-tools-w2-')
    const gateway = new MagpieGateway(() => database.getGatewaySettings())

    seedCourse(database, { id: 'c-w2', name: '热力学' })
    seedSource(database, { id: 'src-a', courseId: 'c-w2', kind: 'slides', title: 'Allowed Slides', pageCount: 6 })
    seedSource(database, { id: 'src-b', courseId: 'c-w2', kind: 'slides', title: 'Hidden Slides', pageCount: 2 })

    seedCourseNode(database, { id: 'node-a', courseId: 'c-w2', sourceId: 'src-a', title: '第一定律' })
    seedCourseNode(database, { id: 'node-b', courseId: 'c-w2', sourceId: 'src-b', title: '机密章节' })

    seedProblem(database, {
      id: 'prob-a',
      courseId: 'c-w2',
      sourceId: 'src-a',
      problemCode: '1-1',
      stemMarkdown: 'A题',
    })
    seedSource(database, { id: 'src-big', courseId: 'c-w2', kind: 'homework', title: 'Big Homework', pageCount: 2 })
    for (let idx = 1; idx <= 10; idx += 1) {
      seedProblem(database, {
        id: `prob-big-${idx}`,
        courseId: 'c-w2',
        sourceId: 'src-big',
        problemCode: `9-${idx}`,
        stemMarkdown: 'S'.repeat(2000),
        visualDescription: 'V'.repeat(1000),
        answerMarkdown: 'A'.repeat(2000),
      })
    }
    seedProblem(database, {
      id: 'prob-b',
      courseId: 'c-w2',
      sourceId: 'src-b',
      problemCode: '2-1',
      stemMarkdown: 'B题'.repeat(30_000),
    })

    for (const protoTool of ['constructor', 'toString', '__proto__']) {
      const res = JSON.parse(
        await executeQaTool({ database, gateway, courseId: 'c-w2', queuedMediaParts: [] }, protoTool, '{}'),
      ) as { error: string }
      expect(res.error).toContain('Unknown tool')
    }

    const treeNodes = JSON.parse(
      await executeQaTool(
        { database, gateway, courseId: 'c-w2', queuedMediaParts: [], scopeSourceIds: ['src-a'] },
        'browseCourseTree',
        '{}',
      ),
    ) as Array<{ nodeId: string; sourceId: string }>
    expect(treeNodes.map(n => n.nodeId)).toEqual(['node-a'])

    const scopedProblems = JSON.parse(
      await executeQaTool(
        { database, gateway, courseId: 'c-w2', queuedMediaParts: [], scopeSourceIds: ['src-a'] },
        'lookupProblems',
        '{}',
      ),
    ) as Array<{ problemId: string }>
    expect(scopedProblems.map(p => p.problemId)).toEqual(['prob-a'])

    const boundedRaw = await executeQaTool(
      { database, gateway, courseId: 'c-w2', queuedMediaParts: [], scopeSourceIds: ['src-big'] },
      'lookupProblems',
      '{}',
    )
    expect(Buffer.byteLength(boundedRaw, 'utf8')).toBeLessThanOrEqual(48 * 1024)
    const boundedProblems = JSON.parse(boundedRaw) as Array<{ problemId: string }>
    expect(boundedProblems.length).toBeGreaterThan(0)
    expect(boundedProblems.length).toBeLessThan(10)

    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const pagesDir = path.join(database.dataDir, 'renders', 'src-a')
    mkdirSync(pagesDir, { recursive: true })
    for (const page of [1, 2, 3, 4]) {
      writeFileSync(path.join(pagesDir, `page-${page}.png`), validPng)
    }
    const queuedMedia: Array<{ type: string }> = []
    const ctx = { database, gateway, courseId: 'c-w2', queuedMediaParts: queuedMedia as never, remainingMediaParts: 2 }
    await executeQaTool(ctx, 'inspectOriginalPages', JSON.stringify({ sourceId: 'src-a', pages: [1, 2, 3, 4] }))
    expect(queuedMedia.filter(part => part.type === 'image_url')).toHaveLength(1)
    expect(ctx.remainingMediaParts).toBe(0)

    const abortedSignal = AbortSignal.abort(new Error('qa cancelled'))
    await expect(
      executeQaTool(
        { database, gateway, courseId: 'c-w2', queuedMediaParts: [], signal: abortedSignal },
        'verifyMathWithJs',
        JSON.stringify({ code: 'return 1' }),
      ),
    ).rejects.toThrow(/qa cancelled/)
    await expect(
      executeQaTool(
        { database, gateway, courseId: 'c-w2', queuedMediaParts: [], signal: abortedSignal },
        'searchCourseMaterials',
        JSON.stringify({ query: '第一定律' }),
      ),
    ).rejects.toThrow(/qa cancelled/)
  })

  it('streams tool-capable askCourseAgent rounds live via onDelta and preserves tool-call ordering', async () => {
    const { database } = resources.openTestDb('unicourse-qa-stream-')
    seedCourse(database, { id: 'c-stream', name: '理论力学' })
    seedSource(database, { id: 'src-s', courseId: 'c-stream', kind: 'slides', title: '静力学', pageCount: 2 })
    seedCourseNode(database, { id: 'node-s', courseId: 'c-stream', sourceId: 'src-s', title: '力系平衡' })

    let round = 0
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        round += 1
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        if (round === 1) {
          res.write(
            `data: ${JSON.stringify({
              model: 'stub-stream-chat',
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_tree_1', function: { name: 'browseCourseTree', arguments: '{}' } },
                    ],
                  },
                },
              ],
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        const chunks = ['平衡', '方程', '如下']
        let idx = 0
        const writeNext = () => {
          if (res.destroyed) {
            return
          }
          if (idx < chunks.length) {
            res.write(
              `data: ${JSON.stringify({
                model: 'stub-stream-chat',
                choices: [{ delta: { content: chunks[idx] } }],
              })}\n\n`,
            )
            idx += 1
            setTimeout(writeNext, 5)
            return
          }
          res.write('data: [DONE]\n\n')
          res.end()
        }
        writeNext()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    try {
      database.saveGatewaySettings({
        ...defaultGatewaySettingsFromEnv(),
        baseUrl: `http://127.0.0.1:${port}/v1`,
      })
      const gateway = new MagpieGateway(() => database.getGatewaySettings())
      const deltas: string[] = []

      const result = await askCourseAgent({
        database,
        gateway,
        courseId: 'c-stream',
        question: '总结静力学平衡',
        onDelta: chunk => deltas.push(chunk),
      })

      expect(round).toBe(2)
      expect(deltas).toEqual(['平衡', '方程', '如下'])
      expect(result.markdown).toBe('平衡方程如下')
      expect(result.modelUsed).toBe('stub-stream-chat')
      expect(result.trace).toHaveLength(1)
      expect(result.trace[0]?.tool).toBe('browseCourseTree')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('aborts remaining askCourseAgent tool calls immediately when webSearch is cancelled in flight', async () => {
    const { database } = resources.openTestDb('unicourse-qa-abort-web-')
    seedCourse(database, { id: 'c-abort', name: '信号与系统' })
    const abortController = new AbortController()
    const exaStarted = { count: 0 }
    const followUpTraces: string[] = []

    await withHttpJsonServer(
      (_req, _body, res) => {
        exaStarted.count += 1
        abortController.abort(new Error('client disconnected'))
        setTimeout(() => {
          if (!res.destroyed) {
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ results: [] }))
          }
        }, 50)
      },
      async exaBaseUrl => {
        await withHttpJsonServer(
          (_req, _body, res) => {
            res.setHeader('Content-Type', 'application/json')
            res.end(
              JSON.stringify({
                model: 'mock-chat',
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'tc-web',
                          type: 'function',
                          function: { name: 'webSearch', arguments: JSON.stringify({ query: 'Fourier transform' }) },
                        },
                        {
                          id: 'tc-tree',
                          type: 'function',
                          function: { name: 'browseCourseTree', arguments: '{}' },
                        },
                      ],
                    },
                  },
                ],
              }),
            )
          },
          async magpieBaseUrl => {
            await withExaEndpointEnv(`${exaBaseUrl}/search`, async () => {
              database.saveGatewaySettings({
                ...defaultGatewaySettingsFromEnv(),
                baseUrl: `${magpieBaseUrl}/v1`,
                exaApiKey: 'exa-abort-key',
              })
              const gateway = new MagpieGateway(() => database.getGatewaySettings())

              await expect(
                askCourseAgent({
                  database,
                  gateway,
                  courseId: 'c-abort',
                  question: 'test abort',
                  signal: abortController.signal,
                  onTrace: step => followUpTraces.push(step.tool),
                }),
              ).rejects.toThrow(/client disconnected/)
              expect(exaStarted.count).toBe(1)
              expect(followUpTraces).toEqual([])
            })
          },
        )
      },
    )
  })

  it('builds invariant [课程资料与章节骨架] across scopes/threads and caps sections on line boundaries', () => {
    const { database } = resources.openTestDb('unicourse-qa-skeleton-')
    seedCourse(database, { id: 'c-skel', name: '弹性力学', term: '2026春' })
    seedSource(database, { id: 's-1', courseId: 'c-skel', kind: 'slides', title: '第一章课件', pageCount: 18 })
    seedSource(database, { id: 's-2', courseId: 'c-skel', kind: 'audio', title: '绪论录音', durationSec: 325.4 })
    seedSource(database, { id: 's-3', courseId: 'c-skel', kind: 'notes', title: '无页数笔记' })
    seedCourseNode(database, {
      id: 'n-1',
      courseId: 'c-skel',
      sourceId: 's-1',
      level: 1,
      title: '平面问题',
      pageStart: 1,
      pageEnd: 10,
    })
    seedCourseNode(database, {
      id: 'n-2',
      courseId: 'c-skel',
      sourceId: 's-1',
      parentId: 'n-1',
      level: 2,
      title: '平衡微分方程',
      pageStart: 3,
      pageEnd: 7,
    })
    seedCourseNode(database, {
      id: 'n-3',
      courseId: 'c-skel',
      sourceId: 's-1',
      parentId: 'n-2',
      level: 3,
      title: '三级细节节点',
      pageStart: 4,
      pageEnd: 5,
    })

    const promptA = buildQaSystemPrompt(database, { id: 'c-skel', name: '弹性力学', term: '2026春' }, false)
    const promptB = buildQaSystemPrompt(database, { id: 'c-skel', name: '弹性力学', term: '2026春' }, false)
    expect(promptA).toBe(promptB)
    expect(promptA).toContain('[课程资料与章节骨架]')
    expect(promptA).toContain('- s-1 | slides | 第一章课件 | 18页')
    expect(promptA).toContain('- s-2 | audio | 绪论录音 | 325秒')
    expect(promptA).toContain('- s-3 | notes | 无页数笔记 | -')
    expect(promptA).toContain('- n-1 | L1 | src=s-1 | p=1-10 | 平面问题')
    expect(promptA).toContain('- n-2 | L2 | src=s-1 | p=3-7 | 平衡微分方程')
    expect(promptA).not.toContain('三级细节节点')
    expect(promptA).toContain('先查骨架再检索')

    seedCourse(database, { id: 'c-cap', name: '大课程', term: '2026春' })
    for (let i = 0; i < 60; i += 1) {
      seedSource(database, {
        id: `big-src-${String(i).padStart(2, '0')}`,
        courseId: 'c-cap',
        kind: 'slides',
        title: `资料${i}-${'甲'.repeat(90)}`,
        pageCount: i + 1,
      })
    }
    for (let i = 0; i < 40; i += 1) {
      seedCourseNode(database, {
        id: `l1-${String(i).padStart(2, '0')}`,
        courseId: 'c-cap',
        sourceId: 'big-src-00',
        level: 1,
        orderIndex: i * 10,
        title: `核心章${i}-${'章'.repeat(50)}`,
      })
    }
    for (let i = 0; i < 160; i += 1) {
      seedCourseNode(database, {
        id: `l2-${String(i).padStart(3, '0')}`,
        courseId: 'c-cap',
        sourceId: 'big-src-00',
        parentId: `l1-${String(i % 40).padStart(2, '0')}`,
        level: 2,
        orderIndex: i,
        title: `小节${i}-${'节'.repeat(80)}`,
      })
    }

    const cappedPrompt = buildQaSystemPrompt(database, { id: 'c-cap', name: '大课程', term: '2026春' }, true)
    const [, skeleton] = cappedPrompt.split('[课程资料与章节骨架]\n')
    expect(skeleton).toBeDefined()
    const [sourcesBlock, nodesBlock] = skeleton!.split('\n\n课程章节：\n')
    const sourcesBody = sourcesBlock!.replace(/^课程资料：\n/, '')
    expect(sourcesBody.length).toBeLessThanOrEqual(maxSkeletonSourcesChars)
    for (const line of sourcesBody.split('\n')) {
      expect(line).toMatch(/^- big-src-\d+ \| slides \| .*\|\s\d+页$/)
    }
    expect(nodesBlock!.length).toBeLessThanOrEqual(maxSkeletonNodesChars)
    const nodeLines = nodesBlock!.split('\n')
    expect(nodeLines.filter(line => line.includes('| L1 |'))).toHaveLength(40)
    expect(nodeLines.some(line => line.includes('| L2 |'))).toBe(true)
    for (const line of nodeLines) {
      expect(line).toMatch(/^- l[12]-\d+ \| L[12] \| src=big-src-00 \| p=--- \| /)
    }
  })

  it('replays multi-turn transcript with tool calls, raw citations, scopeNotice, stripped reasoning_content, zero base64 in SQLite, and graceful missing attachments', async () => {
    const { database } = resources.openTestDb('unicourse-qa-replay-')
    seedCourse(database, { id: 'c-replay', name: '材料力学', term: '2026秋' })
    seedSource(database, { id: 'src-r1', courseId: 'c-replay', kind: 'slides', title: '弯曲应力', pageCount: 5 })
    seedSource(database, { id: 'src-r2', courseId: 'c-replay', kind: 'slides', title: '扭转应力', pageCount: 3 })

    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const rendersDir = path.join(database.dataDir, 'renders', 'src-r1')
    mkdirSync(rendersDir, { recursive: true })
    writeFileSync(path.join(rendersDir, 'page-2.png'), validPng)
    database.db
      .insert(evidenceUnits)
      .values({
        id: 'ev-r1-p2',
        courseId: 'c-replay',
        sourceId: 'src-r1',
        nodeId: null,
        kind: 'pdf_page',
        title: '第2页',
        pageNumber: 2,
        markdownText: '纯弯曲正应力公式',
        visualDescription: '',
        rawNativeText: '',
        hasPuaChars: false,
        imageRelPath: 'renders/src-r1/page-2.png',
        generatorModel: 'test',
      })
      .run()

    const capturedBodies: Array<{
      headers: Record<string, string | string[] | undefined>
      body: Record<string, unknown>
    }> = []
    let callIdx = 0

    await withHttpJsonServer(
      (req, body, res) => {
        res.setHeader('Content-Type', 'application/json')
        capturedBodies.push({ headers: req.headers, body })
        callIdx += 1

        if (callIdx === 1) {
          res.end(
            JSON.stringify({
              model: 'mock-chat',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    reasoning_content: 'internal-turn1-reasoning',
                    tool_calls: [
                      {
                        id: 'tc-page-2',
                        type: 'function',
                        function: {
                          name: 'inspectOriginalPages',
                          arguments: JSON.stringify({ sourceId: 'src-r1', pages: [2] }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 100,
                total_tokens: 1100,
                prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 },
              },
            }),
          )
          return
        }

        if (callIdx === 2) {
          res.end(
            JSON.stringify({
              model: 'mock-chat',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: '纯弯曲正应力为 $\\sigma = My/I$ [[cite:page:src-r1:2]]。',
                  },
                },
              ],
              usage: {
                prompt_tokens: 1500,
                completion_tokens: 80,
                total_tokens: 1580,
                prompt_cache_hit_tokens: 1000,
              },
            }),
          )
          return
        }

        res.end(
          JSON.stringify({
            model: 'mock-chat',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '追问回答 [[cite:page:src-r1:2]]',
                },
              },
            ],
            usage: {
              prompt_tokens: 2000,
              completion_tokens: 50,
              total_tokens: 2050,
              prompt_cache_hit_tokens: 1800,
            },
          }),
        )
      },
      async baseUrl => {
        database.saveGatewaySettings({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        })
        const gateway = new MagpieGateway(() => database.getGatewaySettings())

        const turn1 = await askCourseAgent({
          database,
          gateway,
          courseId: 'c-replay',
          scopeSourceIds: ['src-r1'],
          question: '查看第2页公式',
        })

        expect(turn1.usage).toEqual({
          promptTokens: 2500,
          cachedTokens: 1200,
          cacheWriteTokens: 300,
          completionTokens: 180,
          totalTokens: 2680,
          cacheHitRate: 1200 / 2500,
          llmCalls: 2,
        })

        const expectedCacheKey = `unicourse:qa:c-replay:${turn1.threadId}`
        expect(capturedBodies[0]?.headers['x-session-id']).toBe(expectedCacheKey)
        expect(capturedBodies[0]?.body['prompt_cache_key']).toBe(expectedCacheKey)

        // In-turn round 2 retains reasoning_content from round 1
        const round2Messages = capturedBodies[1]?.body['messages'] as Array<Record<string, unknown>>
        const round2ToolAssistant = round2Messages.find(m => m['role'] === 'assistant')
        expect(round2ToolAssistant?.['reasoning_content']).toBe('internal-turn1-reasoning')

        const storedRows = database.db
          .select()
          .from(chatMessages)
          .where(eq(chatMessages.threadId, turn1.threadId))
          .orderBy(asc(chatMessages.createdAt))
          .all()
        expect(storedRows).toHaveLength(2)
        expect(storedRows[0]!.role).toBe('user')
        expect(storedRows[1]!.role).toBe('assistant')
        expect(storedRows[0]!.createdAt < storedRows[1]!.createdAt).toBe(true)
        expect(storedRows[0]!.wireMessagesJson).toContain('[检索范围限定]')
        expect(storedRows[0]!.wireMessagesJson).toContain('src-r1')
        expect(storedRows[1]!.wireMessagesJson).toContain('[[cite:page:src-r1:2]]')
        expect(storedRows[1]!.wireMessagesJson).not.toContain('data:image/')
        expect(storedRows[1]!.wireMessagesJson).not.toContain('internal-turn1-reasoning')
        expect(storedRows[1]!.contentMarkdown).not.toContain('[[cite:page:src-r1:2]]')

        // Turn 2 replays exact prefix (system prompt identical even with different scopeSourceIds)
        const turn2 = await askCourseAgent({
          database,
          gateway,
          courseId: 'c-replay',
          threadId: turn1.threadId,
          scopeSourceIds: ['src-r2'],
          question: '继续解释 y 的含义',
        })
        expect(turn2.threadId).toBe(turn1.threadId)

        const turn2Messages = capturedBodies[2]?.body['messages'] as Array<Record<string, unknown>>
        expect(turn2Messages[0]?.['content']).toBe(
          (capturedBodies[0]?.body['messages'] as Array<Record<string, unknown>>)[0]?.['content'],
        )
        const replayedUser = turn2Messages[1]
        expect(String(replayedUser?.['content'])).toContain('[检索范围限定]')
        const replayedToolAssistant = turn2Messages[2]
        expect(replayedToolAssistant?.['role']).toBe('assistant')
        expect(Array.isArray(replayedToolAssistant?.['tool_calls'])).toBe(true)
        expect(replayedToolAssistant?.['reasoning_content']).toBeUndefined()
        expect(turn2Messages[3]?.['role']).toBe('tool')
        const replayedMediaContent = turn2Messages[4]?.['content'] as Array<{
          type: string
          image_url?: { url: string }
        }>
        const round2MediaContent = round2Messages.find(m => Array.isArray(m['content']))?.['content'] as Array<{
          type: string
          image_url?: { url: string }
        }>
        expect(replayedMediaContent.find(p => p.type === 'image_url')?.image_url?.url).toBe(
          round2MediaContent.find(p => p.type === 'image_url')?.image_url?.url,
        )
        expect(String(turn2Messages[5]?.['content'])).toContain('[[cite:page:src-r1:2]]')

        // Seed a missing uncached rendered_page descriptor to verify graceful degradation
        database.db
          .insert(chatMessages)
          .values([
            {
              id: 'u-missing-media',
              threadId: turn1.threadId,
              courseId: 'c-replay',
              role: 'user',
              contentMarkdown: '检查缺失图片',
              citationsJson: '[]',
              traceJson: '[]',
              wireMessagesJson: JSON.stringify([
                { kind: 'message', message: { role: 'user', content: '检查缺失图片' } },
              ]),
              createdAt: '2099-01-01T00:00:00.000Z',
            },
            {
              id: 'a-missing-media',
              threadId: turn1.threadId,
              courseId: 'c-replay',
              role: 'assistant',
              contentMarkdown: '已检查',
              citationsJson: '[]',
              traceJson: '[]',
              wireMessagesJson: JSON.stringify([
                {
                  kind: 'media_user',
                  introText: 'attachments:',
                  descriptors: [
                    {
                      kind: 'rendered_page',
                      label: '[高清原图] 第 99 页:',
                      sourceId: 'src-r1',
                      pageNumber: 99,
                      imageRelPath: 'renders/src-r1/page-99-missing.png',
                      maxWidth: 1500,
                    },
                  ],
                },
                { kind: 'message', message: { role: 'assistant', content: '已检查' } },
              ]),
              createdAt: '2099-01-01T00:00:01.000Z',
            },
          ])
          .run()

        await askCourseAgent({
          database,
          gateway,
          courseId: 'c-replay',
          threadId: turn1.threadId,
          question: '图片还在吗',
        })
        const turn3Messages = capturedBodies[3]?.body['messages'] as Array<{
          role: string
          content: string | Array<{ type: string; text?: string }>
        }>
        const missingMediaMsg = turn3Messages.find(
          m => Array.isArray(m.content) && m.content.some(p => p.text?.includes('[原附件已移除]')),
        )
        expect(missingMediaMsg).toBeDefined()
      },
    )
  })

  it('keeps tools, cacheKey, and synthesis directive on final round for both streaming and non-streaming calls', async () => {
    const { database } = resources.openTestDb('unicourse-qa-final-round-')
    seedCourse(database, { id: 'c-final', name: '自动控制' })

    const capturedJsonBodies: Array<Record<string, unknown>> = []
    let jsonRound = 0
    await withHttpJsonServer(
      (_req, body, res) => {
        res.setHeader('Content-Type', 'application/json')
        capturedJsonBodies.push(body)
        jsonRound += 1
        if (jsonRound <= 4) {
          res.end(
            JSON.stringify({
              model: 'mock-chat',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: `tc-${jsonRound}`,
                        type: 'function',
                        function: { name: 'browseCourseTree', arguments: '{}' },
                      },
                    ],
                  },
                },
              ],
            }),
          )
          return
        }
        res.end(
          JSON.stringify({
            model: 'mock-chat',
            choices: [{ message: { role: 'assistant', content: '最终综合回答' } }],
          }),
        )
      },
      async baseUrl => {
        database.saveGatewaySettings({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        })
        const gateway = new MagpieGateway(() => database.getGatewaySettings())
        const res = await askCourseAgent({
          database,
          gateway,
          courseId: 'c-final',
          question: '触发最大轮次',
        })
        expect(res.markdown).toBe('最终综合回答')
        expect(capturedJsonBodies).toHaveLength(5)
        const finalBody = capturedJsonBodies[4]!
        expect(Array.isArray(finalBody['tools'])).toBe(true)
        expect((finalBody['tools'] as unknown[]).length).toBeGreaterThan(0)
        expect(finalBody['tool_choice']).toBe('auto')
        expect(finalBody['prompt_cache_key']).toBe(`unicourse:qa:c-final:${res.threadId}`)
        const finalMessages = finalBody['messages'] as Array<{ role: string; content: string }>
        expect(finalMessages.at(-1)?.role).toBe('user')
        expect(finalMessages.at(-1)?.content).toContain('工具调用轮次已达上限')
        const savedFinal = database.db.select().from(chatMessages).where(eq(chatMessages.id, res.messageId)).get()
        expect(savedFinal?.wireMessagesJson).toContain('工具调用轮次已达上限')
      },
    )

    const capturedSseBodies: Array<Record<string, unknown>> = []
    let sseRound = 0
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        capturedSseBodies.push(body)
        sseRound += 1
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        if (sseRound <= 4) {
          res.write(
            `data: ${JSON.stringify({
              model: 'mock-sse',
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: `sse-tc-${sseRound}`, function: { name: 'browseCourseTree', arguments: '{}' } },
                    ],
                  },
                },
              ],
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.write(
          `data: ${JSON.stringify({
            model: 'mock-sse',
            choices: [{ delta: { content: '流式综合回答' } }],
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    try {
      database.saveGatewaySettings({
        ...defaultGatewaySettingsFromEnv(),
        baseUrl: `http://127.0.0.1:${port}/v1`,
      })
      const gateway = new MagpieGateway(() => database.getGatewaySettings())
      const deltas: string[] = []
      const res = await askCourseAgent({
        database,
        gateway,
        courseId: 'c-final',
        question: '流式最大轮次',
        onDelta: chunk => deltas.push(chunk),
      })
      expect(res.markdown).toBe('流式综合回答')
      expect(deltas).toEqual(['流式综合回答'])
      expect(capturedSseBodies).toHaveLength(5)
      const finalBody = capturedSseBodies[4]!
      expect(Array.isArray(finalBody['tools'])).toBe(true)
      expect((finalBody['tools'] as unknown[]).length).toBeGreaterThan(0)
      expect(finalBody['tool_choice']).toBe('auto')
      expect(finalBody['prompt_cache_key']).toBe(`unicourse:qa:c-final:${res.threadId}`)
      const finalMessages = finalBody['messages'] as Array<{ role: string; content: string }>
      expect(finalMessages.at(-1)?.role).toBe('user')
      expect(finalMessages.at(-1)?.content).toContain('工具调用轮次已达上限')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('compacts history with deterministic forward-fold sticky epochs and drops orphan user rows', async () => {
    expect(
      selectStickyEpochStart(
        [
          { chars: 50, media: 0 },
          { chars: 40, media: 0 },
        ],
        { maxChars: 100, maxMedia: 18 },
      ),
    ).toBe(0)
    expect(
      selectStickyEpochStart(
        [
          { chars: 50, media: 0 },
          { chars: 40, media: 0 },
          { chars: 20, media: 0 },
        ],
        { maxChars: 100, maxMedia: 18 },
      ),
    ).toBe(1)
    expect(
      selectStickyEpochStart(
        [
          { chars: 50, media: 0 },
          { chars: 40, media: 0 },
          { chars: 20, media: 0 },
          { chars: 20, media: 0 },
        ],
        { maxChars: 100, maxMedia: 18 },
      ),
    ).toBe(1)
    expect(
      selectStickyEpochStart(
        [
          { chars: 10, media: 10 },
          { chars: 10, media: 10 },
          { chars: 10, media: 4 },
        ],
        { maxChars: 100, maxMedia: 18 },
      ),
    ).toBe(1)

    const { database } = resources.openTestDb('unicourse-qa-orphans-')
    seedCourse(database, { id: 'c-orphan', name: '概率论' })

    let failGateway = true
    const seenMessages: Array<Array<{ role: string; content: string }>> = []
    await withHttpJsonServer(
      (_req, body, res) => {
        seenMessages.push(body['messages'] as Array<{ role: string; content: string }>)
        if (failGateway) {
          res.statusCode = 500
          res.end('boom')
          return
        }
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            model: 'mock-chat',
            choices: [{ message: { role: 'assistant', content: 'ok' } }],
          }),
        )
      },
      async baseUrl => {
        database.saveGatewaySettings({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        })
        const gateway = new MagpieGateway(() => database.getGatewaySettings())

        await expect(
          askCourseAgent({ database, gateway, courseId: 'c-orphan', question: '失败提问' }),
        ).rejects.toThrow()
        expect(database.db.select().from(chatThreads).all()).toHaveLength(0)
        expect(database.db.select().from(chatMessages).all()).toHaveLength(0)

        database.db
          .insert(chatThreads)
          .values({
            id: 't-orphan',
            courseId: 'c-orphan',
            title: 'Orphan Thread',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          })
          .run()
        database.db
          .insert(chatMessages)
          .values([
            {
              id: 'u-drop-1',
              threadId: 't-orphan',
              courseId: 'c-orphan',
              role: 'user',
              contentMarkdown: '孤儿提问1',
              citationsJson: '[]',
              traceJson: '[]',
              wireMessagesJson: '[]',
              createdAt: '2026-01-01T00:00:01.000Z',
            },
            {
              id: 'u-pair-2',
              threadId: 't-orphan',
              courseId: 'c-orphan',
              role: 'user',
              contentMarkdown: '有效提问2',
              citationsJson: '[]',
              traceJson: '[]',
              wireMessagesJson: '[]',
              createdAt: '2026-01-01T00:00:02.000Z',
            },
            {
              id: 'a-pair-2',
              threadId: 't-orphan',
              courseId: 'c-orphan',
              role: 'assistant',
              contentMarkdown: '有效回答2',
              citationsJson: '[]',
              traceJson: '[]',
              wireMessagesJson: '[]',
              createdAt: '2026-01-01T00:00:03.000Z',
            },
            {
              id: 'u-trailing-3',
              threadId: 't-orphan',
              courseId: 'c-orphan',
              role: 'user',
              contentMarkdown: '尾部未完成提问3',
              citationsJson: '[]',
              traceJson: '[]',
              wireMessagesJson: '[]',
              createdAt: '2026-01-01T00:00:04.000Z',
            },
          ])
          .run()

        failGateway = false
        await askCourseAgent({
          database,
          gateway,
          courseId: 'c-orphan',
          threadId: 't-orphan',
          question: '最新提问4',
        })
        const lastMsgs = seenMessages.at(-1)!
        expect(lastMsgs.map(m => ({ role: m.role, content: m.content }))).toEqual([
          { role: 'system', content: lastMsgs[0]!.content },
          { role: 'user', content: '有效提问2' },
          { role: 'assistant', content: '有效回答2' },
          { role: 'user', content: '最新提问4' },
        ])

        const savedInOrphan = database.db
          .select()
          .from(chatMessages)
          .where(and(eq(chatMessages.threadId, 't-orphan'), eq(chatMessages.contentMarkdown, '最新提问4')))
          .all()
        expect(savedInOrphan).toHaveLength(1)
      },
    )
  })
})
