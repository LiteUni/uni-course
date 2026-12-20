import { existsSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

export const defaultGatewayBaseUrl = 'http://127.0.0.1:3425/v1'
export const defaultGatewayApiKey = 'magpie'
export const defaultIngestModel = 'remote-magpie-sg/devin/gemini-4-hydrogen'
export const defaultIngestFallbacks = [
  'remote-magpie-sg/devin/gemini-4-neon',
  'remote-magpie-sg/devin/gemini-4-argon',
  'remote-magpie-sg/remote-magpie-us/claude/claude-sonnet-5-5',
  'remote-magpie-sg/remote-magpie-us/claude/claude-haiku-5-5',
  'remote-magpie-sg/auto/gemini-4-neon',
]
export const defaultReasoningModel = 'remote-magpie-sg/remote-magpie-us/claude/claude-opus-5-5'
export const defaultReasoningFallbacks = [
  'remote-magpie-sg/remote-magpie-us/claude/claude-sonnet-5-5',
  'remote-magpie-sg/devin/gemini-4-hydrogen',
  'remote-magpie-sg/devin/gemini-4-neon',
  'remote-magpie-sg/auto/gemini-4-carbon',
]
export const defaultChatModel = 'remote-magpie-sg/remote-magpie-us/claude/claude-opus-5-5'
export const defaultChatFallbacks = [...defaultReasoningFallbacks]
export const defaultEmbeddingModel = 'remote-magpie-sg/qiqi-nvidia-nim/nvidia/nemotron-3.5-embed-8b'

export type GatewayModelRole = 'ingest' | 'reasoning' | 'chat'

const blockedMetadataHostnames = new Set(['metadata.google.internal', 'metadata.goog'])

export function hasNoControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 31 || (code >= 127 && code <= 159)) {
      return false
    }
  }
  return true
}

export function normalizeHostForCheck(rawHostname: string): string {
  const trimmed = rawHostname.trim().toLowerCase()
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  return unbracketed.replace(/\.+$/, '')
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  if (net.isIPv4(ip) === false) {
    return undefined
  }
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return undefined
  }
  return parts as [number, number, number, number]
}

function parseIpv6Bytes(rawIp: string): Uint8Array | undefined {
  const zoneIdx = rawIp.indexOf('%')
  const ip = zoneIdx === -1 ? rawIp : rawIp.slice(0, zoneIdx)
  if (net.isIPv6(ip) === false) {
    return undefined
  }

  const doubleColonIdx = ip.indexOf('::')
  if (doubleColonIdx !== -1 && ip.includes('::', doubleColonIdx + 2)) {
    return undefined
  }

  const [leftRaw, rightRaw] =
    doubleColonIdx === -1 ? [ip, undefined] : [ip.slice(0, doubleColonIdx), ip.slice(doubleColonIdx + 2)]

  const parseSide = (side: string): number[] | undefined => {
    if (!side) {
      return []
    }
    const tokens = side.split(':')
    const hextets: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!
      if (token.includes('.')) {
        if (i !== tokens.length - 1) {
          return undefined
        }
        const octets = parseIpv4Octets(token)
        if (!octets) {
          return undefined
        }
        hextets.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) {
          return undefined
        }
        hextets.push(Number.parseInt(token, 16))
      }
    }
    return hextets
  }

  const left = parseSide(leftRaw)
  const right = rightRaw !== undefined ? parseSide(rightRaw) : []
  if (!left || !right) {
    return undefined
  }

  const totalHextets = left.length + right.length
  if (doubleColonIdx === -1 ? totalHextets !== 8 : totalHextets >= 8) {
    return undefined
  }

  const bytes = new Uint8Array(16)
  for (let i = 0; i < left.length; i += 1) {
    const h = left[i]!
    bytes[i * 2] = (h >> 8) & 255
    bytes[i * 2 + 1] = h & 255
  }
  const rightStart = (8 - right.length) * 2
  for (let i = 0; i < right.length; i += 1) {
    const h = right[i]!
    bytes[rightStart + i * 2] = (h >> 8) & 255
    bytes[rightStart + i * 2 + 1] = h & 255
  }
  return bytes
}

function isBlockedIpv4Bytes(a: number, b: number, allowPrivateNetwork: boolean): boolean {
  if (a === 0 || (a === 169 && b === 254) || a >= 224) {
    return true
  }
  if (allowPrivateNetwork) {
    return false
  }
  return (
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

function hasZeroPrefix(bytes: Uint8Array, length: number): boolean {
  for (let i = 0; i < length; i += 1) {
    if (bytes[i] !== 0) {
      return false
    }
  }
  return true
}

function isBlockedIpv6Bytes(bytes: Uint8Array, allowPrivateNetwork: boolean): boolean {
  if (hasZeroPrefix(bytes, 16)) {
    return true
  }
  if (hasZeroPrefix(bytes, 15) && bytes[15] === 1) {
    return !allowPrivateNetwork
  }
  // Block link-local fe80::/10 and multicast ff00::/8
  if ((bytes[0] === 254 && (bytes[1]! & 192) === 128) || bytes[0] === 255) {
    return true
  }
  // Block AWS EC2 IPv6 metadata fd00:ec2::254 even when LAN/ULA gateways are allowed
  if (
    bytes[0] === 253 &&
    bytes[1] === 0 &&
    bytes[2] === 14 &&
    bytes[3] === 194 &&
    hasZeroPrefix(bytes.subarray(4, 14), 10) &&
    bytes[14] === 2 &&
    bytes[15] === 84
  ) {
    return true
  }
  // Block ULA fc00::/7 when private networks are disallowed
  if (!allowPrivateNetwork && (bytes[0]! & 254) === 252) {
    return true
  }

  // IPv4-mapped ::ffff:0:0/96
  if (hasZeroPrefix(bytes, 10) && bytes[10] === 255 && bytes[11] === 255) {
    return isBlockedIpv4Bytes(bytes[12]!, bytes[13]!, allowPrivateNetwork)
  }
  // IPv4-compatible ::/96 (excluding :: and ::1 handled above)
  if (hasZeroPrefix(bytes, 12)) {
    return isBlockedIpv4Bytes(bytes[12]!, bytes[13]!, allowPrivateNetwork)
  }
  // NAT64 local-use 64:ff9b:1::/48 can embed non-zero prefix bits, so block unconditionally
  if (bytes[0] === 0 && bytes[1] === 100 && bytes[2] === 255 && bytes[3] === 155 && bytes[4] === 0) {
    if (bytes[5] === 1) {
      return true
    }
    if (bytes[5] === 0 && hasZeroPrefix(bytes.subarray(6, 12), 6)) {
      return isBlockedIpv4Bytes(bytes[12]!, bytes[13]!, allowPrivateNetwork)
    }
  }
  // 6to4 2002::/16 embeds IPv4 in bytes 2..5
  if (bytes[0] === 32 && bytes[1] === 2) {
    return isBlockedIpv4Bytes(bytes[2]!, bytes[3]!, allowPrivateNetwork)
  }
  // Teredo 2001:0000::/32 embeds obfuscated IPv4 client in bytes 12..15 XOR 255
  if (bytes[0] === 32 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0) {
    return isBlockedIpv4Bytes(bytes[12]! ^ 255, bytes[13]! ^ 255, allowPrivateNetwork)
  }
  return false
}

export function isBlockedHost(rawHostname: string, options?: { allowPrivateNetwork?: boolean }): boolean {
  const allowPrivateNetwork = options?.allowPrivateNetwork === true
  const host = normalizeHostForCheck(rawHostname)
  if (!host) {
    return true
  }
  if (blockedMetadataHostnames.has(host) || host.endsWith('.metadata.google.internal')) {
    return true
  }
  if (!allowPrivateNetwork && (host === 'localhost' || host.endsWith('.localhost'))) {
    return true
  }

  const ipv4 = parseIpv4Octets(host)
  if (ipv4) {
    return isBlockedIpv4Bytes(ipv4[0], ipv4[1], allowPrivateNetwork)
  }

  const ipv6 = parseIpv6Bytes(host)
  if (ipv6) {
    return isBlockedIpv6Bytes(ipv6, allowPrivateNetwork)
  }

  return false
}

function isValidGatewayBaseUrl(raw: string): boolean {
  if (!hasNoControlChars(raw)) {
    return false
  }
  try {
    const parsed = new URL(raw)
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      !isBlockedHost(parsed.hostname, { allowPrivateNetwork: true })
    )
  } catch {
    return false
  }
}

export const gatewaySettingsSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .url()
    .refine(
      isValidGatewayBaseUrl,
      'Gateway baseUrl must be an allowed http/https URL without credentials or query parameters',
    ),
  apiKey: z.string().min(1).refine(hasNoControlChars, 'Invalid characters in apiKey'),
  ingestModel: z.string().min(1).refine(hasNoControlChars, 'Invalid characters in ingestModel'),
  reasoningModel: z.string().min(1).refine(hasNoControlChars, 'Invalid characters in reasoningModel'),
  chatModel: z.string().min(1).refine(hasNoControlChars, 'Invalid characters in chatModel'),
  embeddingModel: z.string().min(1).refine(hasNoControlChars, 'Invalid characters in embeddingModel'),
  exaApiKey: z.string().trim().refine(hasNoControlChars, 'Invalid characters in exaApiKey').default(''),
})

export type GatewaySettings = z.infer<typeof gatewaySettingsSchema>

export const sourceKinds = ['textbook', 'slides', 'notes', 'homework', 'exam', 'answer_key', 'audio', 'video'] as const

export type SourceKind = (typeof sourceKinds)[number]

export const nodeKinds = ['chapter', 'section', 'concept', 'derivation', 'example'] as const
export type NodeKind = (typeof nodeKinds)[number]

export const masteryStatuses = ['unseen', 'learning', 'shaky', 'mastered'] as const
export type MasteryStatus = (typeof masteryStatuses)[number]

export const studyPlanModes = ['preview', 'review'] as const
export type StudyPlanMode = (typeof studyPlanModes)[number]

export const attemptVerdicts = ['correct', 'partial', 'wrong'] as const
export type AttemptVerdict = (typeof attemptVerdicts)[number]

export function defaultGatewaySettingsFromEnv(): GatewaySettings {
  return {
    baseUrl: process.env['MAGPIE_BASE_URL'] ?? defaultGatewayBaseUrl,
    apiKey: process.env['MAGPIE_API_KEY'] ?? defaultGatewayApiKey,
    ingestModel: process.env['UNICOURSE_INGEST_MODEL'] ?? defaultIngestModel,
    reasoningModel: process.env['UNICOURSE_REASONING_MODEL'] ?? defaultReasoningModel,
    chatModel: process.env['UNICOURSE_CHAT_MODEL'] ?? process.env['UNICOURSE_REASONING_MODEL'] ?? defaultChatModel,
    embeddingModel: process.env['UNICOURSE_EMBEDDING_MODEL'] ?? defaultEmbeddingModel,
    exaApiKey: (process.env['EXA_API_KEY'] ?? process.env['UNICOURSE_EXA_API_KEY'] ?? '').trim(),
  }
}

export function hasText(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value.length > 0
}

export function resolveDataDir(overrideDir?: string): string {
  if (hasText(overrideDir)) {
    return path.resolve(overrideDir)
  }
  const envDir = process.env['UNICOURSE_DATA_DIR']
  if (hasText(envDir)) {
    return path.resolve(envDir)
  }
  let dir = process.cwd()
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return path.join(dir, 'data')
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      break
    }
    dir = parent
  }
  return path.resolve(process.cwd(), 'data')
}
