function formatTypstStringContent(raw: string): string {
  return raw.replace(/\0/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function formatTypstString(raw: string): string {
  return `"${formatTypstStringContent(raw)}"`
}

const typstEscapeMap: Record<string, string> = {
  '\0': '',
  '\\': '\\\\',
  '#': '\\#',
  '@': '\\@',
  $: '\\$',
  '*': '\\*',
  _: '\\_',
  '`': '\\`',
  '/': '\\/',
  '=': '\\=',
  '~': '\\~',
  '<': '\\<',
  '>': '\\>',
  '[': '\\[',
  ']': '\\]',
}

export function escapeTypstText(raw: string): string {
  return raw.replace(/[\0\\#@$*_`/=~<>[\]]/g, ch => typstEscapeMap[ch] ?? '')
}

export function renderCornellTypTemplate(documentTitle: string, footerLabel = '自学复习讲义'): string {
  const escapedTitle = formatTypstStringContent(documentTitle)
  const escapedFooter = escapeTypstText(footerLabel)
  return `#let body-font = "霞鶩文楷"
#let cue-font = "Hannotate SC"
#let aside-font = "Long Cang"

#let ink = rgb("#2a2a2a")
#let red-pen = rgb("#d6362f")
#let blue-pen = rgb("#2f5fb3")
#let marker = rgb("#ffe45c").transparentize(35%)

#let setup(body) = {
  set document(title: "${escapedTitle}")
  set page(
    paper: "a4",
    margin: (top: 17mm, bottom: 19mm, x: 19mm),
    footer: context {
      set text(font: (cue-font, "PingFang SC"), size: 8pt, fill: ink)
      line(length: 100%, stroke: .5pt)
      v(2mm)
      grid(
        columns: (1fr, auto),
        [${escapedFooter}], [#counter(page).display("1")],
      )
    },
  )
  set text(font: (body-font, "LXGW WenKai", "Kaiti SC"), size: 11pt, lang: "zh", fill: ink)
  set par(leading: .75em, justify: false)
  set math.equation(numbering: none)
  show math.equation: set text(font: "New Computer Modern Math")
  show math.equation.where(block: true): set block(above: 1em, below: 1em)
  show strong: set text(weight: "medium")
  body
}

#let wave-tiling = tiling(size: (4pt, 2.6pt), curve(
  stroke: .65pt + red-pen,
  curve.move((0pt, 1.3pt)),
  curve.quad((1pt, -.2pt), (2pt, 1.3pt)),
  curve.quad((3pt, 2.8pt), (4pt, 1.3pt)),
))

#let wave(body) = underline(
  stroke: (paint: wave-tiling, thickness: 2.6pt),
  offset: 3pt,
  evade: false,
  body,
)
#let dline(body) = underline(
  stroke: .55pt + blue-pen,
  offset: 2pt,
  evade: false,
  underline(stroke: .55pt + blue-pen, offset: 3.8pt, evade: false, body),
)
#let uline(body) = underline(
  stroke: .6pt + blue-pen,
  offset: 2.5pt,
  evade: false,
  body,
)
#let stress(body) = {
  show regex("\\S"): it => box(it + place(bottom + center, dy: 3.5pt, circle(radius: .85pt, fill: red-pen)))
  body
}
#let ring(body) = box(
  stroke: .7pt + red-pen,
  radius: 50%,
  inset: (x: 3pt),
  outset: (y: 2.5pt),
  body,
)
#let hl(body) = box(fill: marker, outset: (x: 1.5pt, y: 2.5pt), radius: 2pt, body)
#let alert(body) = text(fill: red-pen, body)

#let hand-arrow(paint) = box(width: 1.5em, height: .7em, {
  place(curve(
    stroke: (paint: paint, thickness: .75pt, cap: "round"),
    curve.move((1pt, 6pt)),
    curve.quad((7pt, -1pt), (14.5pt, 4pt)),
  ))
  place(curve(
    stroke: (paint: paint, thickness: .75pt, cap: "round", join: "round"),
    curve.move((10.5pt, 1.8pt)),
    curve.line((14.5pt, 4pt)),
    curve.line((10pt, 6pt)),
  ))
})
#let aside(body) = {
  h(.2em)
  hand-arrow(blue-pen)
  h(.15em)
  text(font: (aside-font, cue-font), size: 1.1em, fill: blue-pen, body)
}

#let columns-stroke(x, y) = (
  bottom: .45pt,
  right: if x == 0 { .45pt } else { none },
)

#let cue-text(body) = {
  show strong: it => text(fill: ink, weight: "bold", it.body)
  text(font: (cue-font, "PingFang SC"), size: 9.5pt, fill: blue-pen, body)
}

#let row(cue, note) = block(
  width: 100%,
  breakable: false,
  above: 0pt,
  below: 0pt,
  grid(
    columns: (27%, 73%),
    inset: (x: 3mm, y: 2.8mm),
    stroke: columns-stroke,
    cue-text(cue), note,
  ),
)

#let module(number, title, subtitle, rows) = {
  block(breakable: false, above: 5mm, below: 0pt, {
    block(
      width: 100%,
      inset: (x: 4mm, y: 2.2mm),
      stroke: (top: 1pt, bottom: .8pt),
      above: 0pt,
      below: 0pt,
      grid(
        columns: (auto, 1fr, auto),
        column-gutter: 4mm,
        align: horizon,
        text(font: (cue-font, "PingFang SC"), size: 14pt, weight: "bold", fill: red-pen, number),
        text(size: 13.5pt, weight: "medium", title),
        text(font: (cue-font, "PingFang SC"), size: 8pt, subtitle),
      ),
    )
    grid(
      columns: (27%, 73%),
      inset: (x: 3mm, y: 1.6mm),
      stroke: columns-stroke,
      text(font: (cue-font, "PingFang SC"), size: 8pt, weight: "bold")[CUES],
      text(font: (cue-font, "PingFang SC"), size: 8pt, weight: "bold")[NOTES],
    )
    row(..rows.first())
  })
  for index in range(1, rows.len()) { row(..rows.at(index)) }
}

#let key(body) = block(
  width: 100%,
  fill: rgb("#ffe45c").transparentize(60%),
  radius: 3pt,
  inset: (x: 3mm, y: 2mm),
  above: .7em,
  below: .7em,
  body,
)
#let pitfall(body) = block(
  width: 100%,
  fill: red-pen.lighten(90%),
  stroke: (left: 2pt + red-pen),
  inset: (x: 3mm, y: 1.6mm),
  above: .7em,
  below: .7em,
  {
    text(font: (aside-font, cue-font), size: 1.15em, fill: red-pen)[易错]
    h(2mm)
    body
  },
)
#let notes-table(columns, headers, ..cells) = table(
  columns: columns,
  inset: 6pt,
  stroke: (x, y) => (bottom: .45pt),
  ..headers.map(it => text(font: (cue-font, "PingFang SC"), weight: "bold", it)),
  ..cells.pos(),
)
#let pd(numerator, denominator, fixed) = {
  $(display((partial #numerator) / (partial #denominator)))_#fixed$
}
#let pd-bracket(numerator, denominator, fixed) = {
  $[display((partial #numerator) / (partial #denominator))]_#fixed$
}
#let frac(numerator, denominator) = $display((#numerator) / (#denominator))$
`
}
