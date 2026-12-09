import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

// Tailscale MagicDNS 호스트로 접속 (Even App에서 QR로 로드)
const DEV_HOST = 'macstudio.tail01f6ff.ts.net'

// 화면에 표시할 버전은 app.json 을 기준으로 한다
const manifest = JSON.parse(readFileSync(new URL('./app.json', import.meta.url), 'utf8')) as { version: string }

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(manifest.version) },
  server: {
    host: true, // 0.0.0.0 바인딩 (Tailscale 인터페이스 포함)
    port: 5173,
    strictPort: true, // 5173이 사용 중이면 다른 포트로 바꾸지 않고 실패 (QR URL 고정)
    allowedHosts: [DEV_HOST],
    hmr: { host: DEV_HOST, port: 5173 },
  },
  build: { target: 'esnext' },
})
