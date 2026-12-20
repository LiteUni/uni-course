import type { AccentFamily, ThemePreference } from '../../ui/theme.ts'
import type { JSX } from '@solidjs/web'
import { createEffect, createSignal, For } from 'solid-js'
import { Button } from '../../components/ui/Button.tsx'
import { Input, Select } from '../../components/ui/Field.tsx'
import { Keycap } from '../../components/ui/Keycap.tsx'
import { SegmentedTabs } from '../../components/ui/SegmentedTabs.tsx'
import { AccentSwatches, SettingRow, SettingSection } from '../../components/ui/SettingGroup.tsx'
import { buildGatewayModelOptions, useGatewaySettings } from '../../settings/gatewaySettings.tsx'
import { prefersReducedMotionNow } from '../../ui/spring.ts'
import { readStoredHandFont, writeStoredHandFont } from '../../ui/theme.ts'

const themeOptions: ReadonlyArray<{ id: ThemePreference; label: string }> = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'system', label: '跟随系统' },
]

export interface SettingFieldCardDef {
  id: string
  searchLower: string
  render: () => JSX.Element
}

function createSettingCard(id: string, searchText: string, render: () => JSX.Element): SettingFieldCardDef {
  return { id, searchLower: searchText.toLowerCase(), render }
}

export function createFieldSettingCards(deps: {
  active: () => boolean
  theme: () => ThemePreference
  onThemeChange: (next: ThemePreference) => void
  accent: () => AccentFamily
  onAccentChange: (next: AccentFamily) => void
}): {
  cards: () => SettingFieldCardDef[]
  totalSettingRows: number
} {
  const gateway = useGatewaySettings()
  const [handFont, setHandFont] = createSignal(readStoredHandFont())

  createEffect(
    () => deps.active(),
    isActive => {
      if (isActive) {
        gateway.ensureLoaded()
      }
    },
  )

  function toggleHandFont(next: boolean) {
    setHandFont(next)
    writeStoredHandFont(next)
  }

  const shortcutItems = [
    { keys: '/', desc: '聚焦场地地平线搜索与 > 命令输入框' },
    { keys: '⌘ ,', desc: '在场地内切换设置视图' },
    { keys: '⌘ 0', desc: '在场地与书桌间飞跃切换' },
    { keys: 'Esc ×2', desc: '从书桌连续按两次返回场地' },
    { keys: '⌘ P', desc: '在书桌左下角打开快速栏位切换器' },
    { keys: '⌘ ↩', desc: '在切换器内将目标分栏并排打开' },
  ] as const

  const cardDefs: SettingFieldCardDef[] = [
    createSettingCard(
      'set-appearance',
      '界面外观 主题 浅色 深色 跟随系统 daybreak starfield 强调色 暮霭 松石 赭石 晚霞 青苔',
      () => (
        <SettingSection title="界面外观">
          <SettingRow label="主题">
            <SegmentedTabs
              ariaLabel="主题"
              items={themeOptions}
              value={deps.theme()}
              onChange={next => deps.onThemeChange(next)}
            />
          </SettingRow>
          <SettingRow label="Cosmofi 强调色">
            <AccentSwatches value={deps.accent()} onChange={next => deps.onAccentChange(next)} />
          </SettingRow>
        </SettingSection>
      ),
    ),
    createSettingCard('set-reading', '阅读与批注 讲义纸面 手写体 标准体 康奈尔 字体 动效 减少动画', () => (
      <SettingSection title="阅读与纸面">
        <SettingRow label="默认讲义字体">
          <SegmentedTabs
            ariaLabel="默认讲义字体"
            items={[
              { id: 'hand', label: '手写批注体' },
              { id: 'sans', label: '标准无衬线' },
            ]}
            value={handFont() ? 'hand' : 'sans'}
            onChange={mode => toggleHandFont(mode === 'hand')}
          />
        </SettingRow>
        <SettingRow label="系统动效偏好">
          <span class="text-xs text-muted">
            {prefersReducedMotionNow() ? '已开启减弱动态效果' : 'Settle / Glide 物理弹簧动效已启用'}
          </span>
        </SettingRow>
      </SettingSection>
    )),
    createSettingCard('set-gateway', '模型网关 接口 协议 api baseurl key 密钥 拉取模型 保存配置', () => (
      <SettingSection title="模型与网关">
        <SettingRow for="field-llm-url" label="API 地址" vertical>
          <Input
            id="field-llm-url"
            spellcheck={false}
            value={gateway.baseUrl()}
            onInput={e => gateway.setBaseUrl(e.currentTarget.value)}
            placeholder="https://api.openai.com/v1"
          />
        </SettingRow>
        <SettingRow for="field-llm-key" label="API 密钥" vertical>
          <div class="flex flex-wrap items-center gap-2">
            <Input
              id="field-llm-key"
              type="password"
              autocomplete="off"
              class="min-w-0 flex-1"
              placeholder="sk-..."
              value={gateway.apiKey()}
              onInput={e => gateway.setApiKey(e.currentTarget.value)}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={gateway.loadingModels()}
              onClick={() => void gateway.refreshModelsList()}
            >
              {gateway.loadingModels() ? '拉取中…' : '拉取模型'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={gateway.savingGateway()}
              onClick={() => void gateway.saveGatewayCredentials()}
            >
              {gateway.savingGateway() ? '保存中…' : '保存'}
            </Button>
          </div>
        </SettingRow>
      </SettingSection>
    )),
    createSettingCard(
      'set-models',
      '模型分配 文档解析模型 ingest 推理与讲义模型 reasoning 聊天问答模型 聊天 问答 对话 chat 向量嵌入模型 embedding',
      () => (
        <SettingSection title="模型分配">
          <SettingRow for="field-ingest-model" label="文档解析模型 (Ingest)" vertical>
            <Select
              id="field-ingest-model"
              wrapperClass="w-full"
              searchable
              allowCustomValue
              options={buildGatewayModelOptions(gateway.models(), gateway.ingestModel())}
              value={gateway.ingestModel()}
              onChange={v => void gateway.updateModelRole('ingest', v)}
            />
          </SettingRow>
          <SettingRow for="field-reasoning-model" label="推理与讲义模型 (Reasoning)" vertical>
            <Select
              id="field-reasoning-model"
              wrapperClass="w-full"
              searchable
              allowCustomValue
              options={buildGatewayModelOptions(gateway.models(), gateway.reasoningModel())}
              value={gateway.reasoningModel()}
              onChange={v => void gateway.updateModelRole('reasoning', v)}
            />
          </SettingRow>
          <SettingRow for="field-chat-model" label="聊天问答模型 (Chat)" vertical>
            <Select
              id="field-chat-model"
              wrapperClass="w-full"
              searchable
              allowCustomValue
              options={buildGatewayModelOptions(gateway.models(), gateway.chatModel())}
              value={gateway.chatModel()}
              onChange={v => void gateway.updateModelRole('chat', v)}
            />
          </SettingRow>
          <SettingRow for="field-embed-model" label="向量嵌入模型 (Embedding)" vertical>
            <Select
              id="field-embed-model"
              wrapperClass="w-full"
              searchable
              allowCustomValue
              options={buildGatewayModelOptions(gateway.models(), gateway.embeddingModel(), 'embedding')}
              value={gateway.embeddingModel()}
              onChange={v => void gateway.updateModelRole('embedding', v)}
            />
          </SettingRow>
        </SettingSection>
      ),
    ),
    createSettingCard('set-exa', '联网检索 网页搜索 网络搜索 外部资料 exa web search api key 密钥', () => (
      <SettingSection title="联网检索 (Exa)">
        <SettingRow for="field-exa-key" label="Exa API 密钥" vertical>
          <form
            class="flex flex-wrap items-center gap-2"
            onSubmit={e => {
              e.preventDefault()
              void gateway.saveExaApiKey()
            }}
          >
            <Input
              id="field-exa-key"
              type="password"
              spellcheck={false}
              autocomplete="off"
              class="min-w-0 flex-1"
              placeholder="留空则关闭聊天联网检索…"
              value={gateway.exaApiKey()}
              onInput={e => gateway.setExaApiKey(e.currentTarget.value)}
            />
            <Button type="submit" size="sm" variant="primary" disabled={gateway.savingExa()}>
              {gateway.savingExa() ? '保存中…' : '保存'}
            </Button>
          </form>
        </SettingRow>
      </SettingSection>
    )),
    createSettingCard('set-shortcuts', '键盘 空间导航 快捷键 esc switcher 切换器 并排', () => (
      <SettingSection title="键盘与空间导航">
        <div class="divide-y divide-separator-subtle">
          <For each={shortcutItems}>
            {item => (
              <div class="flex items-center justify-between gap-3 px-3.5 py-2 text-xs">
                <span class="text-foreground">{item.desc}</span>
                <Keycap keys={item.keys} />
              </div>
            )}
          </For>
        </div>
      </SettingSection>
    )),
  ]

  return {
    cards: () => cardDefs,
    totalSettingRows: 13,
  }
}
