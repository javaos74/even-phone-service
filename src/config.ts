import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'

export interface AppConfig {
  mcpUrl: string
  mcpToken: string
  sttUrl: string
  sttModel: string
  sttApiKey: string
}

const STORAGE_KEY = 'phoneservice.config'

export const DEFAULT_CONFIG: AppConfig = {
  mcpUrl: import.meta.env.VITE_MCP_URL || 'http://localhost:3000/mcp',
  mcpToken: import.meta.env.VITE_MCP_TOKEN || '',
  // OpenRouter Speech-to-Text. 모델 목록: GET https://openrouter.ai/api/v1/audio/transcriptions/models
  sttUrl: import.meta.env.VITE_STT_URL || 'https://openrouter.ai/api/v1/audio/transcriptions',
  sttModel: import.meta.env.VITE_STT_MODEL || 'qwen/qwen-audio-3.1-asr-flash',
  sttApiKey: import.meta.env.VITE_STT_API_KEY || '',
}

// 브라우저 localStorage 는 Even App WebView 에서 유지가 보장되지 않으므로
// SDK 의 setLocalStorage / getLocalStorage 를 사용한다.
export async function loadConfig(bridge: EvenAppBridge): Promise<AppConfig> {
  try {
    const raw = await bridge.getLocalStorage(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_CONFIG }
    const saved = JSON.parse(raw) as Partial<AppConfig>
    // 이전 버전(OpenAI 직접 호출)에서 저장된 STT 설정은 OpenRouter 기본값으로 교체
    if (saved.sttUrl?.includes('api.openai.com')) {
      delete saved.sttUrl
      delete saved.sttModel
      delete saved.sttApiKey
    }
    const merged = { ...DEFAULT_CONFIG }
    for (const key of Object.keys(merged) as (keyof AppConfig)[]) {
      const v = saved[key]
      if (typeof v === 'string' && v.trim() !== '') merged[key] = v.trim()
    }
    return merged
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export async function saveConfig(bridge: EvenAppBridge, config: AppConfig): Promise<boolean> {
  return bridge.setLocalStorage(STORAGE_KEY, JSON.stringify(config))
}
