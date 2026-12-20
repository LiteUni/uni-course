import { hasText } from '../../config/settings.ts'
import { formatTypstString } from './templates.ts'

const maxTransformDepth = 32

const latexCommandMap: Record<string, string> = {
  rightleftharpoons: '"⇌"',
  leftrightharpoons: '"⇌"',
  longleftrightarrow: 'arrow.l.r',
  longrightarrow: 'arrow.r',
  longleftarrow: 'arrow.l',
  leftrightarrow: 'arrow.l.r',
  rightarrow: 'arrow.r',
  leftarrow: 'arrow.l',
  to: 'arrow.r',
  Rightarrow: 'arrow.r.double',
  implies: 'arrow.r.double',
  iff: 'arrow.l.r.double',
  uparrow: 'arrow.t',
  downarrow: 'arrow.b',
  partial: 'partial',
  infty: 'infinity',
  approx: 'approx',
  neq: '!=',
  ne: '!=',
  leq: '<=',
  le: '<=',
  geq: '>=',
  ge: '>=',
  equiv: 'equiv',
  sim: 'tilde.op',
  simeq: 'tilde.eq',
  cong: 'tilde.equiv',
  propto: 'prop',
  subset: 'subset',
  subseteq: 'subset.eq',
  in: 'in',
  notin: 'in.not',
  forall: 'forall',
  exists: 'exists',
  cdot: 'dot',
  cdots: 'dots.c',
  ldots: 'dots.h',
  vdots: 'dots.v',
  ddots: 'dots.down',
  times: 'times',
  div: 'div',
  pm: 'plus.minus',
  mp: 'minus.plus',
  oplus: 'plus.o',
  otimes: 'times.o',
  ominus: 'minus.o',
  circ: 'circle.small',
  degree: 'degree',
  prime: 'prime',
  nabla: 'nabla',
  ell: 'ell',
  hbar: 'planck.reduce',
  sum: 'sum',
  prod: 'product',
  int: 'integral',
  oint: 'integral.cont',
  Alpha: 'Alpha',
  Beta: 'Beta',
  Gamma: 'Gamma',
  Delta: 'Delta',
  Epsilon: 'Epsilon',
  Zeta: 'Zeta',
  Eta: 'Eta',
  Theta: 'Theta',
  Iota: 'Iota',
  Kappa: 'Kappa',
  Lambda: 'Lambda',
  Mu: 'Mu',
  Nu: 'Nu',
  Xi: 'Xi',
  Pi: 'Pi',
  Rho: 'Rho',
  Sigma: 'Sigma',
  Tau: 'Tau',
  Upsilon: 'Upsilon',
  Phi: 'Phi',
  Chi: 'Chi',
  Psi: 'Psi',
  Omega: 'Omega',
  alpha: 'alpha',
  beta: 'beta',
  gamma: 'gamma',
  delta: 'delta',
  epsilon: 'epsilon',
  varepsilon: 'epsilon',
  zeta: 'zeta',
  eta: 'eta',
  theta: 'theta',
  vartheta: 'theta.alt',
  iota: 'iota',
  kappa: 'kappa',
  lambda: 'lambda',
  mu: 'mu',
  nu: 'nu',
  xi: 'xi',
  pi: 'pi',
  varpi: 'pi.alt',
  rho: 'rho',
  varrho: 'rho.alt',
  sigma: 'sigma',
  varsigma: 'sigma.alt',
  tau: 'tau',
  upsilon: 'upsilon',
  phi: 'phi',
  varphi: 'phi',
  chi: 'chi',
  psi: 'psi',
  omega: 'omega',
  ln: 'ln',
  log: 'log',
  lg: 'lg',
  exp: 'exp',
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  cot: 'cot',
  sec: 'sec',
  csc: 'csc',
  arcsin: 'arcsin',
  arccos: 'arccos',
  arctan: 'arctan',
  sinh: 'sinh',
  cosh: 'cosh',
  tanh: 'tanh',
  lim: 'lim',
  min: 'min',
  max: 'max',
  sup: 'sup',
  inf: 'inf',
  arg: 'arg',
  det: 'det',
  dim: 'dim',
  gcd: 'gcd',
  quad: 'quad',
  qquad: 'wide',
  thinspace: 'thin',
}

const typstPreservedMathIdentifiers = new Set([
  ...Object.values(latexCommandMap).filter(v => /^[a-z]+$/i.test(v)),
  'root',
  'sqrt',
  'lr',
  'mat',
  'cases',
  'limits',
  'stretch',
  'bold',
  'italic',
  'cal',
  'bb',
  'hat',
  'overline',
  'underline',
  'tilde',
  'arrow',
  'dot',
  'dif',
  'display',
  'inline',
  'upright',
  'pd',
  'frac',
  'wide',
  'limsup',
  'liminf',
  'mod',
  'Pr',
  'Omicron',
  'omicron',
])

const typstUprightWordIdentifiers = new Set([
  'vap',
  'fus',
  'sub',
  'mix',
  'eq',
  'trs',
  'rev',
  'irrev',
  'tot',
  'eff',
  'sys',
  'surr',
  'amb',
  'ideal',
  'sol',
  'liq',
  'gas',
  'kJ',
  'mol',
  'kPa',
  'MPa',
  'Pa',
  'atm',
  'bar',
  'cal',
  'kcal',
  'aq',
])

const typstDelimiterMap: Record<string, string> = {
  '.': '',
  '(': '(',
  ')': ')',
  '[': '[',
  ']': ']',
  '\\{': '\\{',
  '\\}': '\\}',
  '|': 'bar.v',
  '\\|': 'bar.v.double',
  '\\langle': 'chevron.l',
  '\\rangle': 'chevron.r',
}

const singleArgMathFunctionMap: Record<string, string> = {
  mathbf: 'bold',
  boldsymbol: 'bold',
  mathit: 'italic',
  mathcal: 'cal',
  mathbb: 'bb',
  hat: 'hat',
  widehat: 'hat',
  bar: 'overline',
  overline: 'overline',
  tilde: 'tilde',
  widetilde: 'tilde',
  vec: 'arrow',
  dot: 'dot',
  ddot: 'dot.double',
  underline: 'underline',
}

// Allowlist only dotted Typst math symbols emitted by this converter so std.* code calls are never preserved
const allowedTypstDottedIdentifiers = new Set([
  ...Object.values(latexCommandMap).filter(v => /^[a-z]+(?:\.[a-z]+)+$/i.test(v)),
  ...Object.values(singleArgMathFunctionMap).filter(v => /^[a-z]+(?:\.[a-z]+)+$/i.test(v)),
  'bar.v',
  'bar.v.double',
  'chevron.l',
  'chevron.r',
])

const textRunCommands = new Set(['text', 'textrm', 'mbox', 'mathrm', 'rm', 'operatorname', 'textbf'])

const ignoredMathCommands = new Set([
  'displaystyle',
  'textstyle',
  'scriptstyle',
  'scriptscriptstyle',
  'limits',
  'nolimits',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'biggl',
  'biggr',
  'big',
  'Big',
  'bigg',
  'Bigg',
])

const escapedLatexSymbolMap: Record<string, string> = {
  '\\': ' \\ ',
  '{': '\\{',
  '}': '\\}',
  '|': ' bar.v.double ',
  ',': ' thin ',
  ';': ' thin ',
  ':': ' thin ',
  '!': ' thin ',
  ' ': ' ',
  '%': '\\%',
  $: '\\$',
  '#': '\\#',
  '@': '\\@',
  '"': ' "\\"" ',
  '/': '\\/',
  '[': '\\[',
  ']': '\\]',
  _: '"_"',
  '&': '&',
}

const matrixDelimByEnv: Record<string, string> = {
  pmatrix: '"("',
  bmatrix: '"["',
  vmatrix: '"|"',
  Bmatrix: '"{"',
  matrix: '#none',
}

function escapeUnsafeMathChar(ch: string): string {
  switch (ch) {
    case '#':
      return '\\#'
    case '@':
      return '\\@'
    case '$':
      return '\\$'
    case '"':
      return ' "\\"" '
    case '\\':
      return '\\\\'
    case '`':
      return '\\`'
    case '{':
      return '\\{'
    case '}':
      return '\\}'
    default:
      return ch
  }
}

function escapeUnsafeMathText(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.startsWith('//', i)) {
      out += '\\/\\/'
      i += 1
    } else if (raw.startsWith('/*', i)) {
      out += '\\/\\*'
      i += 1
    } else if (raw.startsWith('*/', i)) {
      out += '\\*\\/'
      i += 1
    } else {
      out += escapeUnsafeMathChar(raw[i]!)
    }
  }
  return out
}

function skipSpaces(src: string, idx: number): number {
  let cur = idx
  while (cur < src.length && /\s/.test(src[cur]!)) {
    cur += 1
  }
  return cur
}

function readDelimitedGroup(
  src: string,
  startIdx: number,
  openChar: string,
  closeChar: string,
): { content: string; nextIdx: number } | undefined {
  if (src[startIdx] !== openChar) {
    return undefined
  }
  let depth = 0
  let cur = startIdx
  while (cur < src.length) {
    const ch = src[cur]!
    if (ch === '\\' && cur + 1 < src.length) {
      cur += 2
      continue
    }
    if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) {
        return { content: src.slice(startIdx + 1, cur), nextIdx: cur + 1 }
      }
    }
    cur += 1
  }
  return undefined
}

function readMathArg(src: string, idx: number): { content: string; nextIdx: number } | undefined {
  const start = skipSpaces(src, idx)
  if (start >= src.length) {
    return undefined
  }
  if (src[start] === '{') {
    return readDelimitedGroup(src, start, '{', '}')
  }
  if (src[start] === '\\') {
    const cmdMatch = src.slice(start).match(/^\\([a-z]+|.)/i)
    if (cmdMatch) {
      return { content: cmdMatch[0], nextIdx: start + cmdMatch[0].length }
    }
  }
  return { content: src[start]!, nextIdx: start + 1 }
}

function readDelimiterToken(src: string, idx: number): { token: string; nextIdx: number } | undefined {
  const start = skipSpaces(src, idx)
  if (start >= src.length) {
    return undefined
  }
  if (src[start] === '\\') {
    const match = src.slice(start).match(/^\\([a-z]+|[{}|])/i)
    if (match) {
      return { token: match[0], nextIdx: start + match[0].length }
    }
  }
  return { token: src[start]!, nextIdx: start + 1 }
}

function findMatchingRightIndex(
  src: string,
  fromIdx: number,
): { endIdx: number; afterRightIdx: number; rightDelim: string } | undefined {
  let depth = 1
  let cur = fromIdx
  while (cur < src.length) {
    if (src.startsWith('\\left', cur) && !/[a-z]/i.test(src[cur + 5] ?? '')) {
      depth += 1
      cur += 5
      continue
    }
    if (src.startsWith('\\right', cur) && !/[a-z]/i.test(src[cur + 6] ?? '')) {
      depth -= 1
      if (depth === 0) {
        const rightTok = readDelimiterToken(src, cur + 6)
        return {
          endIdx: cur,
          afterRightIdx: rightTok?.nextIdx ?? cur + 6,
          rightDelim: rightTok?.token ?? '.',
        }
      }
      cur += 6
      continue
    }
    cur += 1
  }
  return undefined
}

function findMatchingEnvEnd(
  src: string,
  envName: string,
  fromIdx: number,
): { body: string; afterEndIdx: number } | undefined {
  const beginTag = `\\begin{${envName}}`
  const endTag = `\\end{${envName}}`
  let depth = 1
  let cur = fromIdx
  let nextBegin = src.indexOf(beginTag, cur)
  let nextEnd = src.indexOf(endTag, cur)

  while (nextEnd !== -1) {
    if (nextBegin !== -1 && nextBegin < nextEnd) {
      depth += 1
      cur = nextBegin + beginTag.length
      nextBegin = src.indexOf(beginTag, cur)
      if (nextEnd < cur) {
        nextEnd = src.indexOf(endTag, cur)
      }
    } else {
      depth -= 1
      if (depth === 0) {
        return { body: src.slice(fromIdx, nextEnd), afterEndIdx: nextEnd + endTag.length }
      }
      cur = nextEnd + endTag.length
      nextEnd = src.indexOf(endTag, cur)
      if (nextBegin !== -1 && nextBegin < cur) {
        nextBegin = src.indexOf(beginTag, cur)
      }
    }
  }
  return undefined
}

function splitLatexMatrixRows(body: string): string[] {
  return body
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map(r => r.trim())
    .filter(Boolean)
}

function convertMathTextRun(content: string, cmdName: string, depth: number): string {
  const trimmed = content.trim()
  if (cmdName === 'mathrm' && trimmed === 'd') {
    return 'dif'
  }
  if (!/[\\_$^]/.test(content)) {
    const quoted = formatTypstString(content)
    return cmdName === 'textbf' ? `bold(${quoted})` : quoted
  }
  // Handle upright chemical labels like \mathrm{CO_2} or \mathrm{H_2O}
  let out = ''
  let i = 0
  while (i < content.length) {
    const ch = content[i]!
    if (ch === '\\') {
      const arg = readMathArg(content, i)
      if (arg) {
        out += ` ${transformLatexTokens(arg.content, depth + 1)} `
        i = arg.nextIdx
        continue
      }
      out += '\\\\'
      i += 1
      continue
    }
    if (ch === '_' || ch === '^') {
      const sub = readMathArg(content, i + 1)
      if (sub) {
        out += `${ch}(${transformLatexTokens(sub.content, depth + 1)})`
        i = sub.nextIdx
        continue
      }
      out += formatTypstString(ch)
      i += 1
      continue
    }
    if (ch === '$') {
      const close = content.indexOf('$', i + 1)
      if (close !== -1) {
        out += ` ${transformLatexTokens(content.slice(i + 1, close), depth + 1)} `
        i = close + 1
        continue
      }
      out += formatTypstString('$')
      i += 1
      continue
    }
    let end = i
    while (end < content.length && !/[\\_$^]/.test(content[end]!)) {
      end += 1
    }
    const seg = content.slice(i, end)
    out += seg.trim() ? formatTypstString(seg) : seg
    i = end
  }
  const normalized = out.trim()
  return cmdName === 'textbf' ? `bold(${normalized})` : normalized
}

const chemTokenRegex =
  /<=>|<->|->|<-|\^\{([^{}]+)\}|\^(\d*[+-])|\(([slg]|aq)\)|\)(\d+)|([A-Z][a-zA-Z]*)(\d*)|\/\/|\/\*|\*\/|[#@$"\\`{}]/g

function convertChemicalExpression(ceBody: string): string {
  const transformed = ceBody.replace(
    chemTokenRegex,
    (
      token,
      bracedCharge?: string,
      bareCharge?: string,
      phase?: string,
      groupCount?: string,
      elem?: string,
      elemCount?: string,
    ) => {
      if (token === '<=>' || token === '<->') {
        return ' "⇌" '
      }
      if (token === '->') {
        return ' arrow.r '
      }
      if (token === '<-') {
        return ' arrow.l '
      }
      if (bracedCharge !== undefined) {
        return `^(${formatTypstString(bracedCharge)})`
      }
      if (bareCharge !== undefined) {
        return `^(${formatTypstString(bareCharge)})`
      }
      if (phase !== undefined) {
        return `(${formatTypstString(phase)})`
      }
      if (groupCount !== undefined) {
        return `)_${groupCount}`
      }
      if (elem !== undefined) {
        return hasText(elemCount) ? `${formatTypstString(elem)}_${elemCount}` : formatTypstString(elem)
      }
      if (token === '//') {
        return '\\/\\/'
      }
      if (token === '/*') {
        return '\\/\\*'
      }
      if (token === '*/') {
        return '\\*\\/'
      }
      return escapeUnsafeMathChar(token)
    },
  )
  return transformed.replace(/\s+/g, ' ').trim()
}

function convertEnvironmentToTypst(envName: string, body: string, depth: number): string {
  const rows = splitLatexMatrixRows(body)
  if (envName === 'cases') {
    const converted = rows.map(row =>
      row
        .split('&')
        .map(part => transformLatexTokens(part.trim(), depth + 1))
        .join(' quad '),
    )
    return `cases(${converted.join(', ')})`
  }
  if (
    envName === 'aligned' ||
    envName === 'align' ||
    envName === 'align*' ||
    envName === 'gather' ||
    envName === 'gather*' ||
    envName === 'split'
  ) {
    return rows.map(row => transformLatexTokens(row, depth + 1)).join(' \\\n')
  }
  const delim = matrixDelimByEnv[envName]
  if (delim !== undefined) {
    const matrixRows = rows.map(row =>
      row
        .split('&')
        .map(cell => transformLatexTokens(cell.trim(), depth + 1))
        .join(', '),
    )
    return `mat(delim: ${delim}, ${matrixRows.join('; ')})`
  }
  return transformLatexTokens(body, depth + 1)
}

function formatTypstDelimiter(rawDelim: string): string {
  const mapped = typstDelimiterMap[rawDelim]
  if (mapped !== undefined) {
    return mapped
  }
  return formatTypstString(rawDelim.replace(/^\\/, ''))
}

function convertLatexCommand(
  src: string,
  cmd: string,
  afterCmd: number,
  depth: number,
): { text: string; nextIdx: number } | undefined {
  if (cmd === 'begin') {
    const envGroup = readDelimitedGroup(src, skipSpaces(src, afterCmd), '{', '}')
    if (envGroup) {
      const envMatch = findMatchingEnvEnd(src, envGroup.content.trim(), envGroup.nextIdx)
      if (envMatch) {
        return {
          text: convertEnvironmentToTypst(envGroup.content.trim(), envMatch.body, depth),
          nextIdx: envMatch.afterEndIdx,
        }
      }
    }
  }

  if (cmd === 'left') {
    const leftTok = readDelimiterToken(src, afterCmd)
    if (leftTok) {
      const matchedRight = findMatchingRightIndex(src, leftTok.nextIdx)
      if (matchedRight) {
        const inner = transformLatexTokens(src.slice(leftTok.nextIdx, matchedRight.endIdx), depth + 1)
        const lDelim = formatTypstDelimiter(leftTok.token)
        const rDelim = formatTypstDelimiter(matchedRight.rightDelim)
        return {
          text: !lDelim && !rDelim ? inner : `lr(${lDelim}${inner}${rDelim})`,
          nextIdx: matchedRight.afterRightIdx,
        }
      }
    }
  }

  if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
    const num = readMathArg(src, afterCmd)
    const den = num ? readMathArg(src, num.nextIdx) : undefined
    if (num && den) {
      const expr = `(${transformLatexTokens(num.content, depth + 1)}) / (${transformLatexTokens(den.content, depth + 1)})`
      const nextNonSpace = src[skipSpaces(src, den.nextIdx)]
      return {
        text: nextNonSpace === '_' || nextNonSpace === '^' ? `(${expr})` : expr,
        nextIdx: den.nextIdx,
      }
    }
  }

  if (cmd === 'sqrt') {
    const opt = readDelimitedGroup(src, skipSpaces(src, afterCmd), '[', ']')
    const bodyArg = readMathArg(src, opt ? opt.nextIdx : afterCmd)
    if (bodyArg) {
      const bodyTyp = transformLatexTokens(bodyArg.content, depth + 1)
      return {
        text: opt ? `root(${transformLatexTokens(opt.content, depth + 1)}, ${bodyTyp})` : `sqrt(${bodyTyp})`,
        nextIdx: bodyArg.nextIdx,
      }
    }
  }

  if (cmd === 'ce') {
    const arg = readMathArg(src, afterCmd)
    if (arg) {
      return { text: convertChemicalExpression(arg.content), nextIdx: arg.nextIdx }
    }
  }

  if (textRunCommands.has(cmd)) {
    const arg = readMathArg(src, afterCmd)
    if (arg) {
      return { text: ` ${convertMathTextRun(arg.content, cmd, depth)} `, nextIdx: arg.nextIdx }
    }
  }

  const singleArgFn = singleArgMathFunctionMap[cmd]
  if (singleArgFn !== undefined) {
    const arg = readMathArg(src, afterCmd)
    if (arg) {
      return { text: `${singleArgFn}(${transformLatexTokens(arg.content, depth + 1)})`, nextIdx: arg.nextIdx }
    }
  }

  if (cmd === 'overset' || cmd === 'underset') {
    const label = readMathArg(src, afterCmd)
    const base = label ? readMathArg(src, label.nextIdx) : undefined
    if (label && base) {
      const op = cmd === 'overset' ? '^' : '_'
      return {
        text: `limits(${transformLatexTokens(base.content, depth + 1)})${op}(${transformLatexTokens(label.content, depth + 1)})`,
        nextIdx: base.nextIdx,
      }
    }
  }

  if (cmd === 'xrightarrow' || cmd === 'xlongequal') {
    const below = readDelimitedGroup(src, skipSpaces(src, afterCmd), '[', ']')
    const above = readMathArg(src, below ? below.nextIdx : afterCmd)
    if (above) {
      const base = cmd === 'xrightarrow' ? 'stretch(arrow.r)' : 'limits(=)'
      const sup = `^(${transformLatexTokens(above.content, depth + 1)})`
      const sub = below ? `_(${transformLatexTokens(below.content, depth + 1)})` : ''
      return { text: `${base}${sup}${sub}`, nextIdx: above.nextIdx }
    }
  }

  if (ignoredMathCommands.has(cmd)) {
    return { text: '', nextIdx: afterCmd }
  }

  const mapped = latexCommandMap[cmd]
  if (mapped !== undefined) {
    return { text: ` ${mapped} `, nextIdx: afterCmd }
  }

  return undefined
}

function transformLatexTokens(src: string, depth = 0): string {
  if (depth > maxTransformDepth) {
    return formatTypstString(src)
  }

  let out = ''
  let i = 0

  while (i < src.length) {
    const ch = src[i]!

    if (ch === '\\') {
      const next = src[i + 1]
      if (next === undefined) {
        break
      }
      const escapedSymbol = escapedLatexSymbolMap[next]
      if (escapedSymbol !== undefined) {
        out += escapedSymbol
        i += 2
        continue
      }

      const cmdMatch = src.slice(i + 1).match(/^([a-z]+)/i)
      if (!cmdMatch) {
        out += escapeUnsafeMathChar(next)
        i += 2
        continue
      }

      const cmd = cmdMatch[1]!
      const afterCmd = i + 1 + cmd.length
      const handled = convertLatexCommand(src, cmd, afterCmd, depth)
      if (handled) {
        out += handled.text
        i = handled.nextIdx
        continue
      }

      out += ` ${cmd} `
      i = afterCmd
      continue
    }

    if ((ch === '_' || ch === '^') && src[skipSpaces(src, i + 1)] === '{') {
      const group = readDelimitedGroup(src, skipSpaces(src, i + 1), '{', '}')
      if (group) {
        out += `${ch}(${transformLatexTokens(group.content, depth + 1)})`
        i = group.nextIdx
        continue
      }
    }

    if (ch === '{') {
      const group = readDelimitedGroup(src, i, '{', '}')
      if (group) {
        out += transformLatexTokens(group.content, depth + 1)
        i = group.nextIdx
      } else {
        out += '\\{'
        i += 1
      }
      continue
    }

    if (ch === '}') {
      out += '\\}'
      i += 1
      continue
    }

    if (src.startsWith('//', i)) {
      out += '\\/\\/'
      i += 2
      continue
    }
    if (src.startsWith('/*', i)) {
      out += '\\/\\*'
      i += 2
      continue
    }
    if (src.startsWith('*/', i)) {
      out += '\\*\\/'
      i += 2
      continue
    }

    if (ch === '#' || ch === '@' || ch === '$' || ch === '"' || ch === '`') {
      out += escapeUnsafeMathChar(ch)
      i += 1
      continue
    }

    out += ch
    i += 1
  }

  return out
}

function formatSingleWord(word: string): string {
  if (word.length === 1 || typstPreservedMathIdentifiers.has(word)) {
    return word
  }
  if (typstUprightWordIdentifiers.has(word)) {
    return formatTypstString(word)
  }
  return word.split('').join(' ')
}

function normalizeBareMathIdentifiers(typstMath: string): string {
  // Split juxtaposed variable letters outside string quotes so Typst never treats RT or std.read as multi-char symbols or module calls
  let out = ''
  let i = 0
  while (i < typstMath.length) {
    const ch = typstMath[i]!
    if (ch === '"') {
      let end = i + 1
      while (end < typstMath.length) {
        if (typstMath[end] === '\\' && end + 1 < typstMath.length) {
          end += 2
          continue
        }
        if (typstMath[end] === '"') {
          end += 1
          break
        }
        end += 1
      }
      out += typstMath.slice(i, end)
      i = end
      continue
    }
    if (/[a-z]/i.test(ch)) {
      let end = i
      while (end < typstMath.length) {
        if (/[a-z]/i.test(typstMath[end]!)) {
          end += 1
          continue
        }
        if (
          typstMath[end] === '.' &&
          end > i &&
          /[a-z]/i.test(typstMath[end - 1] ?? '') &&
          /[a-z]/i.test(typstMath[end + 1] ?? '')
        ) {
          end += 1
          continue
        }
        break
      }
      const chain = typstMath.slice(i, end)
      if (!chain.includes('.')) {
        out += formatSingleWord(chain)
      } else if (allowedTypstDottedIdentifiers.has(chain)) {
        out += chain
      } else {
        out += chain
          .split('.')
          .map(segment => formatSingleWord(segment))
          .join(' . ')
      }
      i = end
      continue
    }
    out += ch
    i += 1
  }
  return out
    .replace(/[ \t]+/g, ' ')
    .replace(/ ([_^])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim()
}

function stripTrailingBareBackslash(typstMath: string): string {
  let trailingSlashes = 0
  for (let i = typstMath.length - 1; i >= 0 && typstMath[i] === '\\'; i -= 1) {
    trailingSlashes += 1
  }
  // Odd trailing backslash before a closing inline `$` would escape `$` into literal text
  return trailingSlashes % 2 === 1 ? typstMath.slice(0, -1).trimEnd() : typstMath
}

export function convertLatexBodyToTypst(latex: string): string {
  const cleaned = latex.replace(/\0/g, '').trim()
  if (!cleaned) {
    return ''
  }
  const transformed = transformLatexTokens(cleaned)
  const normalized = normalizeBareMathIdentifiers(transformed)
  return stripTrailingBareBackslash(normalized) || escapeUnsafeMathText(cleaned)
}
