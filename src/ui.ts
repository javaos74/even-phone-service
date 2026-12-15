// 휴대폰(Even App WebView) 화면: 상태 표시, 안경 화면 미러, 최근 인식 결과, 설정.
import type { AppConfig } from './config'

type Status = 'idle' | 'listening' | 'working' | 'error'

declare const __APP_VERSION__: string
const APP_VERSION = __APP_VERSION__
export const DEVELOPER = {
  name: 'Charles Kim',
  repo: 'github.com/javaos74/even-phone-service',
}

let statusEl: HTMLDivElement
let mirrorEl: HTMLPreElement
let logEl: HTMLUListElement
let form: HTMLFormElement

type FieldKey = Exclude<keyof AppConfig, 'nluUrl' | 'nluModel'>

const FIELDS: { key: FieldKey; label: string; type: string; placeholder: string }[] = [
  { key: 'mcpUrl', label: 'MCP 서버 URL', type: 'url', placeholder: 'http://localhost:3000/mcp' },
  { key: 'mcpToken', label: 'MCP 토큰 (선택)', type: 'password', placeholder: 'MCP_TOKEN 값' },
  { key: 'sttUrl', label: 'OpenRouter STT URL', type: 'url', placeholder: 'https://openrouter.ai/api/v1/audio/transcriptions' },
  { key: 'sttModel', label: 'STT 모델', type: 'text', placeholder: 'qwen/qwen-audio-3.1-asr-flash' },
  { key: 'sttApiKey', label: 'OpenRouter API 키', type: 'password', placeholder: 'sk-or-v1-...' },
  // 말로 하기: URL·배포 이름은 빌드 시 .env.local 값을 쓰고, 키만 여기서 입력받는다
  { key: 'nluApiKey', label: 'Azure OpenAI API 키 (말로 하기)', type: 'password', placeholder: 'api-key' },
]

export function mountUi(onSave: (cfg: AppConfig) => Promise<void>) {
  const app = document.querySelector<HTMLDivElement>('#app')!
  app.innerHTML = `
    <main class="panel">
      <header>
        <h1>전화서비스</h1>
        <div id="status" class="status status-idle">준비 중…</div>
      </header>

      <section class="card">
        <h2>안경 화면</h2>
        <pre id="mirror" class="mirror">-</pre>
      </section>

      <section class="card">
        <h2>사용 방법</h2>
        <ol class="help">
          <li>안경에서 메뉴를 선택(탭)합니다.</li>
          <li>[0. 말로 하기]에서는 한 문장으로 말합니다. 예) "고운에게 6시 반쯤 도착한다고 문자 보내줘" → 다듬은 내용을 확인한 뒤 보냅니다.</li>
          <li>안내가 나오면 한국어로 말합니다. 말을 멈추면 자동으로 인식합니다(탭하면 바로 인식).</li>
          <li>목록에서 항목을 고르고, 확인 화면에서 탭하면 실행됩니다.</li>
          <li>두 번 탭: 뒤로 / 첫 화면에서는 종료.</li>
        </ol>
      </section>

      <section class="card">
        <h2>최근 기록</h2>
        <ul id="log" class="log"></ul>
      </section>

      <details class="card">
        <summary>설정</summary>
        <form id="settings">
          ${FIELDS.map(
            f => `<label>${f.label}<input name="${f.key}" type="${f.type}" placeholder="${f.placeholder}" autocomplete="off" /></label>`,
          ).join('')}
          <p class="note">URL 을 바꾸면 app.json 의 network whitelist 에도 같은 호스트가 있어야 합니다.</p>
          <button type="submit">저장</button>
        </form>
      </details>

      <footer class="about">
        <div>전화서비스 v${APP_VERSION}</div>
        <div>개발자: ${DEVELOPER.name}</div>
        <div>${DEVELOPER.repo}</div>
      </footer>
    </main>
  `
  statusEl = app.querySelector('#status')!
  mirrorEl = app.querySelector('#mirror')!
  logEl = app.querySelector('#log')!
  form = app.querySelector('#settings')!

  form.addEventListener('submit', async e => {
    e.preventDefault()
    const data = new FormData(form)
    // 화면에 없는 항목(nluUrl, nluModel)은 loadConfig 에서 빌드 기본값으로 채워진다
    const cfg = Object.fromEntries(FIELDS.map(f => [f.key, String(data.get(f.key) ?? '').trim()])) as unknown as AppConfig
    await onSave(cfg)
  })
  injectStyles()
}

export function fillSettings(cfg: AppConfig) {
  for (const f of FIELDS) {
    const input = form?.elements.namedItem(f.key) as HTMLInputElement | null
    if (input) input.value = cfg[f.key]
  }
}

export function setStatus(kind: Status, text: string) {
  if (!statusEl) return
  statusEl.className = `status status-${kind}`
  statusEl.textContent = text
}

export function setMirror(text: string) {
  if (mirrorEl) mirrorEl.textContent = text
}

export function log(text: string) {
  if (!logEl) return
  const li = document.createElement('li')
  const time = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  li.textContent = `${time}  ${text}`
  logEl.prepend(li)
  while (logEl.children.length > 30) logEl.lastElementChild?.remove()
}

function injectStyles() {
  // Even App 다크 테마 토큰. 브랜드 노랑(#FEF991)은 강조에만 사용, 안경용 초록은 폰 UI 에 쓰지 않음.
  const css = `
    :root { color-scheme: dark; }
    html, body { margin: 0; background: #111111; color: #FFFFFF;
      font: 16px/1.45 -apple-system, BlinkMacSystemFont, 'Source Han Sans', 'Apple SD Gothic Neo', 'Noto Sans KR', system-ui, sans-serif;
      letter-spacing: -0.01em; }
    .panel { display: flex; flex-direction: column; gap: 16px; max-width: 640px; margin: 0 auto; padding: 20px; box-sizing: border-box; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    h1 { font-size: 24px; font-weight: 600; margin: 0; letter-spacing: -0.02em; }
    h2, summary { font-size: 13px; font-weight: 500; color: #8A8A8A; margin: 0 0 8px; }
    summary { cursor: pointer; margin: 0; }
    .card { background: #1A1A1A; border-radius: 12px; padding: 16px; }
    .status { font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid #3E3E3E; color: #8A8A8A; white-space: nowrap; }
    .status-listening { color: #111111; background: #FEF991; border-color: #FEF991; }
    .status-working { color: #FFFFFF; border-color: #8A8A8A; }
    .status-error { color: #FF453A; border-color: #FF453A; }
    .mirror { margin: 0; white-space: pre-wrap; word-break: break-word; font: inherit; font-size: 15px; min-height: 96px; }
    .help { margin: 0; padding-left: 20px; font-size: 14px; color: #D0D0D0; }
    .log { list-style: none; margin: 0; padding: 0; font-size: 13px; color: #D0D0D0; max-height: 220px; overflow: auto; }
    .log li { padding: 4px 0; border-bottom: 1px solid #262626; word-break: break-word; }
    form { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
    label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: #8A8A8A; }
    input { font: inherit; color: #FFFFFF; background: rgba(255,255,255,0.08); border: 0; border-radius: 8px; padding: 10px 12px; }
    .note { font-size: 12px; color: #8A8A8A; margin: 0; }
    .about { font-size: 12px; color: #8A8A8A; text-align: center; line-height: 1.6; padding: 8px 0 16px; }
    button { font: inherit; font-weight: 600; color: #111111; background: #FEF991; border: 0; border-radius: 999px; padding: 12px; }
  `
  const style = document.createElement('style')
  style.textContent = css
  document.head.appendChild(style)
}
