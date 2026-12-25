/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BRIDGE_URL?: string
  readonly VITE_BRIDGE_TOKEN?: string
  readonly VITE_STT_URL?: string
  readonly VITE_STT_MODEL?: string
  readonly VITE_STT_API_KEY?: string
  readonly VITE_NLU_URL?: string
  readonly VITE_NLU_MODEL?: string
  readonly VITE_NLU_API_KEY?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
