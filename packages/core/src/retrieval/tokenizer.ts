import { Jieba } from '@node-rs/jieba'
import { dict } from '@node-rs/jieba/dict.js'

const maxFtsInputChars = 8000
const maxFtsQueryChars = 2000
const maxFtsQueryTerms = 24
const maxTokenCacheSize = 256
const maxCachedTextLength = 256
const hasWordCharRegex = /[\p{L}\p{N}]/u

let sharedJieba: Jieba | undefined
const shortTokenCache = new Map<string, readonly string[]>()

function getJieba(): Jieba {
  if (!sharedJieba) {
    sharedJieba = Jieba.withDict(dict)
  }
  return sharedJieba
}

export function normalizeProblemCode(raw: string): string {
  return raw
    .replace(/^(?:习题|例题|题|题目|Problem|Ex\.?)\s*/iu, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[．。]/g, '.')
    .replace(/[—–−]/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase()
}

export function extractProblemCodeVariants(raw: string): string[] {
  const tokens = new Set<string>()
  const matches = raw.slice(0, maxFtsInputChars).matchAll(/\d+\s*[-–—.]\s*\d+(?:\s*[（(]\s*[a-z0-9]+\s*[）)])?/gi)
  for (const match of matches) {
    const norm = normalizeProblemCode(match[0])
    tokens.add(norm)
    tokens.add(norm.replace(/[()]/g, ''))
    const base = norm.replace(/\([a-z0-9]+\)$/i, '')
    if (base) {
      tokens.add(base)
      tokens.add(base.replace(/[-.]/g, ' '))
    }
    tokens.add(norm.replace(/[-.()]/g, '_'))
  }
  return [...tokens]
}

function tokenizeFtsWords(text: string): readonly string[] {
  const cleaned = text.replace(/[\0\uE000-\uF8FF]/g, ' ').trim()
  if (!cleaned) {
    return []
  }
  if (cleaned.length <= maxCachedTextLength) {
    const cached = shortTokenCache.get(cleaned)
    if (cached) {
      shortTokenCache.delete(cleaned)
      shortTokenCache.set(cleaned, cached)
      return cached
    }
  }

  const words = getJieba().cutForSearch(cleaned.slice(0, maxFtsInputChars), true)
  const out: string[] = []
  for (const word of words) {
    if (word.length === 0 || (word.length === 1 && word <= ' ')) {
      continue
    }
    const trimmed = word.trim()
    if (trimmed && hasWordCharRegex.test(trimmed)) {
      out.push(trimmed)
    }
  }

  if (cleaned.length <= maxCachedTextLength) {
    if (shortTokenCache.size >= maxTokenCacheSize) {
      const oldestKey = shortTokenCache.keys().next().value
      if (oldestKey !== undefined) {
        shortTokenCache.delete(oldestKey)
      }
    }
    shortTokenCache.set(cleaned, out)
  }

  return out
}

function quoteFtsTerm(rawTerm: string): string | undefined {
  const cleaned = rawTerm.replace(/\0/g, '').trim()
  if (!cleaned || !hasWordCharRegex.test(cleaned)) {
    return undefined
  }
  return `"${cleaned.replace(/"/g, '""')}"`
}

export function segmentForFts(text: string): string {
  return tokenizeFtsWords(text).join(' ')
}

export function buildFtsMatchQueryWithVariants(query: string, precomputedCodeVariants?: readonly string[]): string {
  const boundedQuery = query.replace(/\0/g, '').slice(0, maxFtsQueryChars)
  if (!boundedQuery.trim()) {
    return ''
  }

  const codeTokens = precomputedCodeVariants ?? extractProblemCodeVariants(boundedQuery)
  const terms = new Set<string>()

  for (const code of codeTokens) {
    const quoted = quoteFtsTerm(code)
    if (quoted !== undefined) {
      terms.add(quoted)
      if (terms.size >= maxFtsQueryTerms) {
        return [...terms].join(' OR ')
      }
    }
  }

  const segmentedTokens = tokenizeFtsWords(boundedQuery)
  for (const token of segmentedTokens) {
    const quoted = quoteFtsTerm(token)
    if (quoted !== undefined) {
      terms.add(quoted)
      if (terms.size >= maxFtsQueryTerms) {
        break
      }
    }
  }

  return [...terms].join(' OR ')
}

export function buildFtsMatchQuery(query: string): string {
  return buildFtsMatchQueryWithVariants(query)
}
