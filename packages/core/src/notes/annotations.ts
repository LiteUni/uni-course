export const noteInlineMarkTags = ['wave', 'dline', 'uline', 'stress', 'ring', 'hl', 'alert', 'aside'] as const

export const noteAnnotationPromptGuide = [
  '必须熟练运用以下九类「学霸笔记」标注语法来压缩冗余废话并突出重点（允许内部嵌套 `$...$` 公式）：',
  '- 块级重点框：`:::key\\n$$核心公式、定理或必背句型模板$$\\n:::`',
  '- 块级易错警示框：`:::pitfall\\n容易混淆的边界、语法搭配或条件错误\\n:::`',
  '- 行内标注：`[[wave:老师课堂强调的高频考点]]`、`[[dline:严格定义或成立条件]]`、`[[uline:一般要点]]`、`[[stress:缺一不可/只有/必须]]`、`[[ring:易混概念]]`、`[[hl:行内必背公式、句型或结论]]`、`[[alert:考法提示]]`、`[[aside:简短补充说明]]`',
  '- 通过标注体系删去约三成过渡套话与空洞解释，只保留概念边界、成立条件、原理规则、解题/写作骨架、典型例题与易错点。',
].join('\n')
