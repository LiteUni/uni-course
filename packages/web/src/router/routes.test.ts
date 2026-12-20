import { createRoot, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { createAppRouter } from './router.ts'
import { buildLocationHref, parseLocation } from './routes.ts'

describe('path router parsing and serialization', () => {
  it('parses home, canonicalizes bare course path, and handles unknown paths', () => {
    expect(parseLocation('/', '', '')).toEqual({
      route: { kind: 'home' },
      ref: null,
      needsCanonicalReplace: false,
    })

    const bareCourse = parseLocation('/courses/pchem-1', '', '')
    expect(bareCourse).toEqual({
      route: { kind: 'course', courseId: 'pchem-1', tab: 'notes' },
      ref: null,
      needsCanonicalReplace: true,
    })
    expect(buildLocationHref(bareCourse.route, bareCourse.ref)).toBe('/courses/pchem-1/notes')

    const unknown = parseLocation('/does-not-exist/abc', '', '')
    expect(unknown).toEqual({
      route: { kind: 'home' },
      ref: null,
      needsCanonicalReplace: true,
    })
  })

  it('round-trips deep links across notes, plan, qa, practice, and orthogonal ref drawer params', () => {
    const cases = [
      '/courses/c1/notes/n1?node=sec-2&ref=page%3Asrc-1%3A5#m-03',
      '/courses/c1/plan/p1?node=ch-8',
      '/courses/c1/qa/t1?ask=%E9%97%AE%E9%A2%98',
      '/courses/c1/practice/problems/prob-7?node=ch-8&origin=ai_generated&ref=crop%3Aprob-7',
      '/courses/c1/practice/weaknesses?ref=media%3Aaud-1%3A12-45',
    ]

    for (const href of cases) {
      const url = new URL(href, 'http://localhost')
      const parsed = parseLocation(url.pathname, url.search, url.hash)
      expect(parsed.needsCanonicalReplace).toBe(false)
      expect(buildLocationHref(parsed.route, parsed.ref)).toBe(href)
    }
  })

  it('parses page bbox ref cleanly', () => {
    const parsed = parseLocation('/courses/c1/notes', '?ref=page:src-1:3:100,200,400,500', '')
    expect(parsed.ref).toEqual({
      kind: 'page',
      sourceId: 'src-1',
      pageNumber: 3,
      bbox: [100, 200, 400, 500],
    })
  })

  it('rejects dot traversal segments in route paths and ref params', () => {
    expect(parseLocation('/courses/..', '', '')).toEqual({
      route: { kind: 'home' },
      ref: null,
      needsCanonicalReplace: true,
    })

    expect(parseLocation('/courses/c1/notes/..', '?ref=page:..:1', '')).toEqual({
      route: { kind: 'course', courseId: 'c1', tab: 'notes' },
      ref: null,
      needsCanonicalReplace: true,
    })

    expect(parseLocation('/courses/c1/practice/problems/.', '?ref=crop:..', '')).toEqual({
      route: { kind: 'course', courseId: 'c1', tab: 'practice', practiceView: 'problems' },
      ref: null,
      needsCanonicalReplace: true,
    })
  })

  it('rejects oversized ref parameters, flags trailing slashes for canonicalization, and validates href segments', () => {
    expect(parseLocation('/courses/c1/notes/', '', '')).toEqual({
      route: { kind: 'course', courseId: 'c1', tab: 'notes' },
      ref: null,
      needsCanonicalReplace: true,
    })
    expect(parseLocation('/courses/c1/notes', '?ref=page:src-1:3:1,2,3,4,5', '').ref).toBeNull()
    expect(parseLocation('/courses/c1/notes', '?ref=page:src-1:3:extra:tail', '').ref).toBeNull()
    expect(parseLocation('/courses/c1/notes', '?ref=media:src-1:1-2-3', '').ref).toBeNull()

    expect(() => buildLocationHref({ kind: 'course', courseId: 'c1/bad', tab: 'notes' })).toThrow(
      'Invalid path segment',
    )
  })

  it('canonicalizes popstate URLs and skips duplicate navigate pushes', () => {
    window.history.replaceState(null, '', '/courses/c1/notes')
    const pushSpy = vi.spyOn(window.history, 'pushState')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')

    let router!: ReturnType<typeof createAppRouter>
    const dispose = createRoot(disposeRoot => {
      router = createAppRouter()
      return disposeRoot
    })
    try {
      flush()
      router.navigate({ kind: 'course', courseId: 'c1', tab: 'notes' })
      expect(pushSpy).not.toHaveBeenCalled()

      window.history.replaceState(null, '', '/courses/c1/notes/')
      replaceSpy.mockClear()
      window.dispatchEvent(new PopStateEvent('popstate'))
      expect(replaceSpy).toHaveBeenCalledWith(null, '', '/courses/c1/notes')
      expect(router.route()).toEqual({ kind: 'course', courseId: 'c1', tab: 'notes' })
    } finally {
      dispose()
      vi.restoreAllMocks()
      window.history.replaceState(null, '', '/')
    }
  })
})
