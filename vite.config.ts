import { defineConfig } from 'vite'

// Tailscale MagicDNS 호스트로 접속 (Even App에서 QR로 로드)
const DEV_HOST = 'macstudio.tail01f6ff.ts.net'

export default defineConfig({
  server: {
    host: true, // 0.0.0.0 바인딩 (Tailscale 인터페이스 포함)
    port: 5173,
    strictPort: true, // 5173이 사용 중이면 다른 포트로 바꾸지 않고 실패 (QR URL 고정)
    allowedHosts: [DEV_HOST],
    hmr: { host: DEV_HOST, port: 5173 },
  },
  build: { target: 'esnext' },
})
