import type { GatewayModelEntry, GatewaySettings } from '../api/client.ts'
import type { SelectOption } from '../components/ui/Field.tsx'
import type { Accessor, ParentProps } from 'solid-js'
import { createContext, createSignal, useContext } from 'solid-js'
import { api } from '../api/client.ts'
import { pushToast } from '../components/ui/Toast.tsx'
import { errorMessage } from '../lib/errors.ts'

type ModelRole = 'ingest' | 'reasoning' | 'chat' | 'embedding'

const modelRoles: readonly ModelRole[] = ['ingest', 'reasoning', 'chat', 'embedding']

const roleSettingsKey: Record<ModelRole, 'ingestModel' | 'reasoningModel' | 'chatModel' | 'embeddingModel'> = {
  ingest: 'ingestModel',
  reasoning: 'reasoningModel',
  chat: 'chatModel',
  embedding: 'embeddingModel',
}

const requiredGatewayFields = [
  'baseUrl',
  'apiKey',
  'ingestModel',
  'reasoningModel',
  'chatModel',
  'embeddingModel',
] as const

interface GatewaySettingsController {
  baseUrl: Accessor<string>
  setBaseUrl: (value: string) => void
  apiKey: Accessor<string>
  setApiKey: (value: string) => void
  exaApiKey: Accessor<string>
  setExaApiKey: (value: string) => void
  ingestModel: Accessor<string>
  reasoningModel: Accessor<string>
  chatModel: Accessor<string>
  embeddingModel: Accessor<string>
  models: Accessor<GatewayModelEntry[]>
  loadingModels: Accessor<boolean>
  savingGateway: Accessor<boolean>
  savingExa: Accessor<boolean>
  ensureLoaded: () => void
  refreshModelsList: () => Promise<void>
  saveGatewayCredentials: () => Promise<void>
  saveExaApiKey: () => Promise<void>
  updateModelRole: (role: ModelRole, nextValue: string) => Promise<boolean>
  flushPendingSave: () => Promise<void>
  unsavedChatModel: () => string | undefined
}

const GatewaySettingsContext = createContext<GatewaySettingsController | null>(null)

export function buildGatewayModelOptions(
  models: readonly GatewayModelEntry[],
  current: string,
  mode: 'llm' | 'embedding' = 'llm',
): SelectOption[] {
  const filtered = models.filter(m =>
    mode === 'embedding' ? m.type === 'embedding' || m.id === current : m.type !== 'embedding' || m.id === current,
  )
  const baseList = filtered.length > 0 ? filtered : models
  const seen = new Set<string>()
  const out: SelectOption[] = []
  for (const entry of baseList) {
    if (seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    out.push({
      value: entry.id,
      label: entry.displayName || entry.id,
      ...(entry.inputModalities.length > 0 ? { description: entry.inputModalities.join(' / ') } : {}),
    })
  }
  if (current.trim() !== '' && !seen.has(current)) {
    out.unshift({ value: current, label: current })
  }
  return out
}

function createFieldState(initial: string) {
  let current = initial
  let editSeq = 0
  const [get, setSignal] = createSignal(initial)
  const apply = (next: string) => {
    current = next
    setSignal(next)
  }
  const set = (next: string) => {
    editSeq += 1
    apply(next)
  }
  return {
    get,
    peek: () => current,
    revision: () => editSeq,
    set,
    applyIfUnedited: (expectedSeq: number, next: string) => {
      if (editSeq !== expectedSeq) {
        return false
      }
      apply(next)
      return true
    },
  }
}

function createGatewaySettingsController(): GatewaySettingsController {
  const baseUrl = createFieldState('')
  const apiKey = createFieldState('')
  const exaApiKey = createFieldState('')
  const roleFields = {
    ingest: createFieldState(''),
    reasoning: createFieldState(''),
    chat: createFieldState(''),
    embedding: createFieldState(''),
  }
  const [models, setModels] = createSignal<GatewayModelEntry[]>([])
  const [loadingModels, setLoadingModels] = createSignal(false)
  const [savingGateway, setSavingGateway] = createSignal(false)
  const [savingExa, setSavingExa] = createSignal(false)

  let committedBaseUrl = ''
  let committedApiKey = ''
  let committedExaApiKey = ''
  let committedChatModel = ''
  let exaEdited = false
  let loadStarted = false
  let initialLoadPromise: Promise<void> | null = null
  let saveSeq = 0
  let inFlightSave: Promise<boolean> | null = null
  const editedRoles = new Set<ModelRole>()

  function setExaApiKey(value: string) {
    exaEdited = true
    exaApiKey.set(value)
  }

  function applyModelsFromSettings(saved: GatewaySettings, expectedRevs?: Record<ModelRole, number>) {
    for (const role of modelRoles) {
      const value = saved[roleSettingsKey[role]]
      if (expectedRevs !== undefined) {
        roleFields[role].applyIfUnedited(expectedRevs[role], value)
      } else {
        roleFields[role].set(value)
      }
    }
  }

  function captureFieldRevisions() {
    return {
      baseUrl: baseUrl.revision(),
      apiKey: apiKey.revision(),
      exa: exaApiKey.revision(),
      roles: {
        ingest: roleFields.ingest.revision(),
        reasoning: roleFields.reasoning.revision(),
        chat: roleFields.chat.revision(),
        embedding: roleFields.embedding.revision(),
      },
    }
  }

  function buildCurrentPayload(targetBaseUrl: string, targetApiKey: string, targetExaApiKey?: string): GatewaySettings {
    return {
      baseUrl: targetBaseUrl,
      apiKey: targetApiKey,
      exaApiKey: targetExaApiKey ?? (exaEdited ? exaApiKey.peek().trim() : committedExaApiKey),
      ingestModel: roleFields.ingest.peek().trim(),
      reasoningModel: roleFields.reasoning.peek().trim(),
      chatModel: roleFields.chat.peek().trim(),
      embeddingModel: roleFields.embedding.peek().trim(),
    }
  }

  async function enqueueSettingsSave<T>(params: {
    waitInitialLoad?: boolean
    prepare: () => { payload: GatewaySettings; snapshot: T } | null
    onSuccess: (saved: GatewaySettings, snapshot: T, isLatest: boolean) => void
    onError: (msg: string) => void
  }): Promise<boolean> {
    const seq = ++saveSeq
    const previousSave = inFlightSave
    const run = (async (): Promise<boolean> => {
      if (previousSave !== null) {
        await previousSave.catch(() => false)
      }
      if (params.waitInitialLoad === true && committedBaseUrl === '' && initialLoadPromise !== null) {
        await initialLoadPromise
      }
      const prepared = params.prepare()
      if (prepared === null) {
        return false
      }
      try {
        const saved = await api.saveSettings(prepared.payload)
        committedBaseUrl = saved.settings.baseUrl
        committedApiKey = saved.settings.apiKey
        committedExaApiKey = saved.settings.exaApiKey ?? ''
        committedChatModel = saved.settings.chatModel
        params.onSuccess(saved.settings, prepared.snapshot, seq === saveSeq)
        return true
      } catch (error) {
        params.onError(errorMessage(error))
        return false
      }
    })()

    inFlightSave = run
    try {
      return await run
    } finally {
      if (inFlightSave === run) {
        inFlightSave = null
      }
    }
  }

  function ensureLoaded() {
    if (loadStarted) {
      return
    }
    loadStarted = true
    initialLoadPromise = api
      .getSettings()
      .then(res => {
        const s = res.settings
        const nextExa = s.exaApiKey ?? ''
        committedBaseUrl = s.baseUrl
        committedApiKey = s.apiKey
        committedExaApiKey = nextExa
        committedChatModel = s.chatModel
        if (!baseUrl.peek()) {
          baseUrl.applyIfUnedited(0, s.baseUrl)
        }
        if (!apiKey.peek()) {
          apiKey.applyIfUnedited(0, s.apiKey)
        }
        if (!exaEdited) {
          exaApiKey.applyIfUnedited(0, nextExa)
        }
        for (const role of modelRoles) {
          if (!editedRoles.has(role)) {
            roleFields[role].applyIfUnedited(0, s[roleSettingsKey[role]])
          }
        }
      })
      .catch((error: unknown) => {
        pushToast({ tone: 'danger', message: errorMessage(error), dedupeKey: 'settings-load' })
      })
    void api
      .listGatewayModels()
      .then(res => setModels(res.models))
      .catch(() => {})
  }

  async function refreshModelsList() {
    setLoadingModels(true)
    try {
      const res = await api.listGatewayModels()
      setModels(res.models)
      pushToast({
        tone: 'success',
        message: `已从网关拉取 ${res.models.length} 个可用模型`,
        dedupeKey: 'settings-gateway',
      })
    } catch (error) {
      pushToast({ tone: 'danger', message: errorMessage(error), dedupeKey: 'settings-gateway' })
    } finally {
      setLoadingModels(false)
    }
  }

  async function saveGatewayCredentials() {
    setSavingGateway(true)
    try {
      await enqueueSettingsSave({
        prepare: () => ({
          payload: buildCurrentPayload(baseUrl.peek().trim(), apiKey.peek().trim()),
          snapshot: captureFieldRevisions(),
        }),
        onSuccess: (saved, snapshot, isLatest) => {
          baseUrl.applyIfUnedited(snapshot.baseUrl, saved.baseUrl)
          apiKey.applyIfUnedited(snapshot.apiKey, saved.apiKey)
          if (exaApiKey.applyIfUnedited(snapshot.exa, saved.exaApiKey ?? '')) {
            exaEdited = false
          }
          if (isLatest) {
            applyModelsFromSettings(saved, snapshot.roles)
          }
          pushToast({ tone: 'success', message: '网关与模型配置已保存并生效', dedupeKey: 'settings-gateway' })
        },
        onError: message => pushToast({ tone: 'danger', message, dedupeKey: 'settings-gateway' }),
      })
    } finally {
      setSavingGateway(false)
    }
  }

  async function saveExaApiKey() {
    setSavingExa(true)
    try {
      await enqueueSettingsSave({
        waitInitialLoad: true,
        prepare: () => ({
          payload: buildCurrentPayload(
            committedBaseUrl || baseUrl.peek().trim(),
            committedApiKey || apiKey.peek().trim(),
            exaApiKey.peek().trim(),
          ),
          snapshot: { exaRev: exaApiKey.revision() },
        }),
        onSuccess: (saved, snapshot) => {
          const nextExa = saved.exaApiKey ?? ''
          if (exaApiKey.applyIfUnedited(snapshot.exaRev, nextExa)) {
            exaEdited = false
          }
          pushToast({
            tone: 'success',
            message: nextExa !== '' ? 'Exa 密钥已保存，聊天联网检索已启用' : '已清空 Exa 密钥，联网检索已关闭',
            dedupeKey: 'settings-exa',
          })
        },
        onError: message => pushToast({ tone: 'danger', message, dedupeKey: 'settings-exa' }),
      })
    } finally {
      setSavingExa(false)
    }
  }

  async function updateModelRole(role: ModelRole, nextValue: string): Promise<boolean> {
    const trimmed = nextValue.trim()
    if (trimmed === '') {
      return false
    }
    if (trimmed === roleFields[role].peek().trim()) {
      return true
    }

    editedRoles.add(role)
    roleFields[role].set(trimmed)

    return enqueueSettingsSave({
      waitInitialLoad: true,
      prepare: () => {
        const payload = buildCurrentPayload(
          committedBaseUrl || baseUrl.peek().trim(),
          committedApiKey || apiKey.peek().trim(),
        )
        if (!requiredGatewayFields.every(key => payload[key] !== '')) {
          return null
        }
        return { payload, snapshot: captureFieldRevisions().roles }
      },
      onSuccess: (saved, snapshot, isLatest) => {
        if (isLatest) {
          applyModelsFromSettings(saved, snapshot)
        } else {
          roleFields[role].applyIfUnedited(snapshot[role], saved[roleSettingsKey[role]])
        }
        pushToast({ tone: 'success', message: '模型分配已自动保存', dedupeKey: 'settings-models' })
      },
      onError: message => pushToast({ tone: 'danger', message, dedupeKey: 'settings-models' }),
    })
  }

  async function flushPendingSave() {
    for (;;) {
      const current = inFlightSave
      if (current === null) {
        return
      }
      await current.catch(() => false)
      if (inFlightSave === current) {
        return
      }
    }
  }

  function unsavedChatModel(): string | undefined {
    const current = roleFields.chat.peek().trim()
    if (current === '' || current === committedChatModel) {
      return undefined
    }
    return current
  }

  return {
    baseUrl: baseUrl.get,
    setBaseUrl: baseUrl.set,
    apiKey: apiKey.get,
    setApiKey: apiKey.set,
    exaApiKey: exaApiKey.get,
    setExaApiKey,
    ingestModel: roleFields.ingest.get,
    reasoningModel: roleFields.reasoning.get,
    chatModel: roleFields.chat.get,
    embeddingModel: roleFields.embedding.get,
    models,
    loadingModels,
    savingGateway,
    savingExa,
    ensureLoaded,
    refreshModelsList,
    saveGatewayCredentials,
    saveExaApiKey,
    updateModelRole,
    flushPendingSave,
    unsavedChatModel,
  }
}

export function GatewaySettingsProvider(props: ParentProps) {
  const controller = createGatewaySettingsController()
  return <GatewaySettingsContext value={controller}>{props.children}</GatewaySettingsContext>
}

export function useGatewaySettings(): GatewaySettingsController {
  return useContext(GatewaySettingsContext) ?? createGatewaySettingsController()
}
