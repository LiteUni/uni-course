import type { CourseSummary } from '../../api/client.ts'
import type { FieldComposer } from './fieldState.ts'
import { createEffect, createMemo, createSignal, onSettled, Show } from 'solid-js'
import { api } from '../../api/client.ts'
import { IconClose } from '../../components/Icons.tsx'
import { NoticeBanner } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { Field, Input, Select } from '../../components/ui/Field.tsx'
import { FileDropTrigger } from '../../components/ui/FileDropTrigger.tsx'
import { SegmentedTabs } from '../../components/ui/SegmentedTabs.tsx'
import { errorMessage, isAbortError } from '../../lib/errors.ts'

const sourceKindOptions = [
  { value: 'textbook', label: '课本教材 (PDF)' },
  { value: 'slides', label: '教学课件 (PDF)' },
  { value: 'notes', label: '个人笔记 / 模板 (PDF / DOCX / MD / 图片)' },
  { value: 'homework', label: '课后习题 / 作业 (PDF / 图片)' },
  { value: 'exam', label: '历年试卷 / 模拟题 (PDF / 图片)' },
  { value: 'audio', label: '课堂录音 / 字幕 (MP3 / M4A / WAV / SRT)' },
] as const

const importModeOptions = [
  { id: 'directory', label: '本地文件夹' },
  { id: 'upload', label: '单个文件' },
] as const

const uploadAccept = '.pdf,.docx,.png,.jpg,.jpeg,.webp,.mp3,.m4a,.wav,.ogg,.mp4,.mkv,.mov,.md,.txt,.srt,.vtt'
const maxUploadBytes = 200 * 1024 * 1024

export function CourseComposerCard(props: {
  composer: NonNullable<FieldComposer>
  courses: ReadonlyArray<CourseSummary>
  onClose: () => void
  onCreateCourse: (name: string, term: string) => Promise<void>
  onImported: (courseId: string) => Promise<void>
}) {
  const [name, setName] = createSignal('')
  const [term, setTerm] = createSignal('2026秋')
  const [mode, setMode] = createSignal<'directory' | 'upload'>('directory')
  const [dirPath, setDirPath] = createSignal('')
  const [subpaths, setSubpaths] = createSignal('')
  const [sourceKind, setSourceKind] = createSignal('slides')
  const [title, setTitle] = createSignal('')
  const [selectedFile, setSelectedFile] = createSignal<File | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [errorMsg, setErrorMsg] = createSignal('')

  let mounted = true
  let submitSeq = 0
  let activeAbort: AbortController | null = null

  function invalidatePendingWork() {
    submitSeq += 1
    activeAbort?.abort()
    activeAbort = null
    setBusy(false)
    setErrorMsg('')
  }

  const composerKey = createMemo(() =>
    props.composer.kind === 'import' ? `import:${props.composer.courseId}` : 'new-course',
  )

  createEffect(
    composerKey,
    () => {
      invalidatePendingWork()
    },
    { defer: true },
  )

  onSettled(() => () => {
    mounted = false
    submitSeq += 1
    activeAbort?.abort()
    activeAbort = null
  })

  function handleClose() {
    invalidatePendingWork()
    props.onClose()
  }

  const importCourseName = () => {
    if (props.composer.kind !== 'import') {
      return ''
    }
    const targetId = props.composer.courseId
    return props.courses.find(c => c.id === targetId)?.name ?? ''
  }

  async function submitNewCourse(event: SubmitEvent) {
    event.preventDefault()
    const trimmed = name().trim()
    if (!trimmed || busy()) {
      return
    }
    const seq = ++submitSeq
    setBusy(true)
    setErrorMsg('')
    try {
      await props.onCreateCourse(trimmed, term().trim())
      if (!mounted || seq !== submitSeq) {
        return
      }
      setName('')
      props.onClose()
    } catch (error) {
      if (mounted && seq === submitSeq) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (mounted && seq === submitSeq) {
        setBusy(false)
      }
    }
  }

  async function submitImport(event: SubmitEvent) {
    event.preventDefault()
    if (props.composer.kind !== 'import' || busy()) {
      return
    }
    const courseId = props.composer.courseId
    if (mode() === 'upload') {
      const file = selectedFile()
      if (!file) {
        setErrorMsg('请先选择需要导入的课程文件')
        return
      }
      if (file.size === 0) {
        setErrorMsg('所选文件为空，请重新选择')
        return
      }
      if (file.size > maxUploadBytes) {
        setErrorMsg('单个文件大小不能超过 200 MiB')
        return
      }
    }

    const seq = ++submitSeq
    const controller = new AbortController()
    activeAbort = controller
    setBusy(true)
    setErrorMsg('')
    try {
      if (mode() === 'directory') {
        const filters = subpaths()
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
        await api.importDirectory(courseId, dirPath().trim(), filters.length > 0 ? filters : undefined, {
          signal: controller.signal,
        })
      } else {
        const file = selectedFile()!
        await api.uploadSource(courseId, file, sourceKind(), title().trim() || undefined, {
          signal: controller.signal,
        })
      }
      if (!mounted || seq !== submitSeq || controller.signal.aborted) {
        return
      }
      await props.onImported(courseId)
      if (!mounted || seq !== submitSeq || controller.signal.aborted) {
        return
      }
      props.onClose()
    } catch (error) {
      if (!mounted || seq !== submitSeq || controller.signal.aborted || isAbortError(error)) {
        return
      }
      setErrorMsg(errorMessage(error))
    } finally {
      if (activeAbort === controller) {
        activeAbort = null
      }
      if (mounted && seq === submitSeq) {
        setBusy(false)
      }
    }
  }

  return (
    <div class="rounded-[12px] border border-accent/45 bg-surface p-4">
      <Show when={props.composer.kind === 'new-course'}>
        <form class="space-y-3" onSubmit={e => void submitNewCourse(e)}>
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-sm font-semibold text-heading">新建课程空间</h2>
            <button
              type="button"
              aria-label="收起新建课程"
              onClick={handleClose}
              class="cursor-pointer rounded-md p-1 text-muted hover:bg-hover hover:text-heading"
            >
              <IconClose class="size-3.5" />
            </button>
          </div>
          <Field for="field-new-course-name" label="课程名称">
            <Input
              id="field-new-course-name"
              autofocus
              placeholder="如：物理化学 / 材料力学 Ⅰ"
              value={name()}
              onInput={e => setName(e.currentTarget.value)}
            />
          </Field>
          <Field for="field-new-course-term" label="学期">
            <Input
              id="field-new-course-term"
              placeholder="2026秋"
              value={term()}
              onInput={e => setTerm(e.currentTarget.value)}
            />
          </Field>
          <Show when={errorMsg()}>
            <NoticeBanner tone="danger">{errorMsg()}</NoticeBanner>
          </Show>
          <div class="flex items-center justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" onClick={handleClose}>
              取消
            </Button>
            <Button size="sm" type="submit" variant="primary" disabled={busy() || !name().trim()}>
              {busy() ? '创建中…' : '创建并上桌'}
            </Button>
          </div>
        </form>
      </Show>

      <Show when={props.composer.kind === 'import'}>
        <form class="space-y-3" onSubmit={e => void submitImport(e)}>
          <div class="flex items-center justify-between gap-2">
            <h2 class="min-w-0 truncate text-sm font-semibold text-heading">
              导入课程资料{importCourseName() ? ` · ${importCourseName()}` : ''}
            </h2>
            <button
              type="button"
              aria-label="收起导入卡片"
              onClick={handleClose}
              class="cursor-pointer rounded-md p-1 text-muted hover:bg-hover hover:text-heading"
            >
              <IconClose class="size-3.5" />
            </button>
          </div>
          <SegmentedTabs
            ariaLabel="导入方式"
            items={importModeOptions}
            value={mode()}
            onChange={m => setMode(m)}
            class="w-fit"
          />
          <Show when={mode() === 'directory'}>
            <Field for="field-import-dir" label="文件夹路径">
              <Input
                id="field-import-dir"
                autofocus
                spellcheck={false}
                value={dirPath()}
                onInput={e => setDirPath(e.currentTarget.value)}
                placeholder="/Users/mzwing/Downloads/材料力学"
              />
            </Field>
            <Field for="field-import-subpaths" label="子路径过滤（逗号分隔，留空导入全部）">
              <Input
                id="field-import-subpaths"
                spellcheck={false}
                value={subpaths()}
                onInput={e => setSubpaths(e.currentTarget.value)}
                placeholder="例如: 课件/8, 作业/8"
              />
            </Field>
          </Show>
          <Show when={mode() === 'upload'}>
            <Field for="field-import-kind" label="资料类别">
              <Select
                id="field-import-kind"
                wrapperClass="w-full"
                options={sourceKindOptions}
                value={sourceKind()}
                onChange={v => setSourceKind(v)}
              />
            </Field>
            <Field for="field-import-title" label="标题（可选）">
              <Input
                id="field-import-title"
                value={title()}
                onInput={e => setTitle(e.currentTarget.value)}
                placeholder="留空自动取文件名"
              />
            </Field>
            <FileDropTrigger
              id="field-import-file"
              size="md"
              fileName={selectedFile()?.name}
              placeholder="选择 PDF / 图片 / 音视频"
              accept={uploadAccept}
              onFileChange={setSelectedFile}
            />
          </Show>
          <Show when={errorMsg()}>
            <NoticeBanner tone="danger">{errorMsg()}</NoticeBanner>
          </Show>
          <div class="flex items-center justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" onClick={handleClose}>
              取消
            </Button>
            <Button size="sm" type="submit" variant="primary" disabled={busy()}>
              {busy() ? '导入中…' : '开始导入'}
            </Button>
          </div>
        </form>
      </Show>
    </div>
  )
}
