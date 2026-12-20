import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.ts'
import { clearToasts } from '../components/ui/Toast.tsx'
import { GatewaySettingsProvider, useGatewaySettings } from './gatewaySettings.tsx'

afterEach(() => {
  clearToasts()
  cleanup()
  vi.restoreAllMocks()
})

describe('gatewaySettings save queueing and edit preservation', () => {
  it('commits queued saves sequentially and preserves concurrent user edits across fields', async () => {
    vi.spyOn(api, 'getSettings').mockResolvedValue({
      settings: {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-initial',
        exaApiKey: 'exa-initial',
        ingestModel: 'm-ingest',
        reasoningModel: 'm-reason',
        chatModel: 'm-chat',
        embeddingModel: 'm-embed',
      },
    })
    vi.spyOn(api, 'listGatewayModels').mockResolvedValue({ models: [] })

    let resolveFirstSave!: (val: { settings: Awaited<ReturnType<typeof api.getSettings>>['settings'] }) => void
    const saveCalls: Array<Record<string, unknown>> = []
    const saveSpy = vi
      .spyOn(api, 'saveSettings')
      .mockImplementationOnce(
        async payload =>
          new Promise(resolve => {
            saveCalls.push(payload as unknown as Record<string, unknown>)
            resolveFirstSave = resolve
          }),
      )
      .mockImplementation(async payload => {
        saveCalls.push(payload as unknown as Record<string, unknown>)
        return { settings: payload }
      })

    let ctrl!: ReturnType<typeof useGatewaySettings>
    function Harness() {
      ctrl = useGatewaySettings()
      ctrl.ensureLoaded()
      return null
    }

    render(() => (
      <GatewaySettingsProvider>
        <Harness />
      </GatewaySettingsProvider>
    ))

    await waitFor(() => {
      expect(ctrl.baseUrl()).toBe('https://api.example.com/v1')
    })

    ctrl.setBaseUrl('https://gateway-1.example.com/v1')
    ctrl.setApiKey('sk-first')
    const firstSave = ctrl.saveGatewayCredentials()

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1)
    })

    // User types a newer Exa key and newer gateway URL while the first save is still in flight
    ctrl.setExaApiKey('exa-typed-during-save')
    ctrl.setBaseUrl('https://gateway-2.example.com/v1')
    const secondSave = ctrl.saveExaApiKey()

    resolveFirstSave({
      settings: {
        baseUrl: 'https://gateway-1.example.com/v1',
        apiKey: 'sk-masked-1',
        exaApiKey: 'exa-initial',
        ingestModel: 'm-ingest',
        reasoningModel: 'm-reason',
        chatModel: 'm-chat',
        embeddingModel: 'm-embed',
      },
    })

    await Promise.all([firstSave, secondSave])

    expect(saveCalls).toHaveLength(2)
    expect(saveCalls[1]?.['baseUrl']).toBe('https://gateway-1.example.com/v1')
    expect(saveCalls[1]?.['exaApiKey']).toBe('exa-typed-during-save')
    expect(ctrl.baseUrl()).toBe('https://gateway-2.example.com/v1')
    expect(ctrl.exaApiKey()).toBe('exa-typed-during-save')
  })
})
