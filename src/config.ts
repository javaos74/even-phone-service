import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'

export interface AppConfig {
  /** G2 Bridge 주소 (빌드 값) */
  bridgeUrl: string
  /** G2 Bridge 앱 화면에 표시되는 토큰 */
  bridgeToken: string
  sttUrl: string
  sttModel: string
  sttApiKey: string
  // "말로 하기" 자연어 해석(Azure OpenAI Responses API)
  nluUrl: string
  nluModel: string
  nluApiKey: string
}

const STORAGE_KEY = 'phoneservice.config'

/** 저장된 설정을 무시하고 항상 빌드 기본값을 쓰는 항목 */
const BUILD_ONLY_KEYS: (keyof AppConfig)[] = ['bridgeUrl', 'nluUrl', 'nluModel']

export const DEFAULT_CONFIG: AppConfig = {
  // 휴대폰의 G2 Bridge 앱 (phone 모듈)
  bridgeUrl: import.meta.env.VITE_BRIDGE_URL || 'http://127.0.0.1:8765',
  bridgeToken: import.meta.env.VITE_BRIDGE_TOKEN || '',
  // OpenRouter Speech-to-Text. 모델 목록: GET https://openrouter.ai/api/v1/audio/transcriptions/models
  sttUrl: import.meta.env.VITE_STT_URL || 'https://openrouter.ai/api/v1/audio/transcriptions',
  sttModel: import.meta.env.VITE_STT_MODEL || 'qwen/qwen-audio-3.1-asr-flash',
  sttApiKey: import.meta.env.VITE_STT_API_KEY || '',
  // 예: https://<리소스>.openai.azure.com/openai/v1 (모델 = 배포 이름)
  //     또는 전체 URL https://<리소스>.openai.azure.com/openai/v1/responses
  nluUrl: import.meta.env.VITE_NLU_URL || '',
  nluModel: import.meta.env.VITE_NLU_MODEL || '',
  nluApiKey: import.meta.env.VITE_NLU_API_KEY || '',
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
      // 브릿지 주소, Azure OpenAI URL·배포 이름은 설정 화면에서 바꾸지 않고 항상 빌드 값(.env.local)을 따른다
      if (BUILD_ONLY_KEYS.includes(key)) continue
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
