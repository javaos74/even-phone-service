// 전화서비스 for Even Realities G2 — Charles Kim (github.com/javaos74/even-phone-service)
import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { PhoneServiceApp } from './app'
import { loadConfig, saveConfig, type AppConfig } from './config'
import { errorMessage, PhoneBridge } from './phone'
import * as ui from './ui'

let app: PhoneServiceApp | null = null

const bridge = await waitForEvenAppBridge()

ui.mountUi(async (cfg: AppConfig) => {
  const ok = await saveConfig(bridge, cfg)
  const merged = await loadConfig(bridge)
  ui.fillSettings(merged)
  app?.updateConfig(merged)
  ui.log(ok ? '설정을 저장했습니다' : '설정 저장 실패')
  void checkBridge(merged)
})

/** G2 Bridge 앱과 전화 기능 상태를 기록에 남긴다 */
async function checkBridge(cfg: AppConfig) {
  try {
    const h = await new PhoneBridge(cfg.bridgeUrl, cfg.bridgeToken).health()
    if (!h.enabled) ui.log(`G2 Bridge v${h.version} 연결됨 · 브릿지 앱에서 [전화·문자]를 켜세요`)
    else if (h.state !== 'running') ui.log(`G2 Bridge v${h.version} 연결됨 · 전화 기능 ${h.state}${h.message ? ` (${h.message})` : ''}`)
    else ui.log(`G2 Bridge v${h.version} 연결됨 · 전화 기능 준비 완료` + (cfg.bridgeToken ? '' : ' · [설정]에 토큰을 입력하세요'))
  } catch (err) {
    ui.log(`G2 Bridge 연결 안 됨: ${errorMessage(err)}`)
  }
}

const config = await loadConfig(bridge)
ui.fillSettings(config)
void checkBridge(config)
if (!config.sttApiKey) ui.log('OpenRouter API 키가 없습니다. [설정]에서 입력하세요.')
if (!config.nluUrl) ui.log('Azure OpenAI URL 이 빌드에 없습니다(.env.local 의 VITE_NLU_URL). 말로 하기는 규칙 기반으로 동작합니다.')
else if (!config.nluApiKey) ui.log('Azure OpenAI API 키가 없습니다. 말로 하기를 쓰려면 [설정]에서 입력하세요.')

app = new PhoneServiceApp(bridge, config)

const unsubscribe = bridge.onEvenHubEvent(event => app?.handleEvent(event))

window.addEventListener('beforeunload', () => {
  app?.shutdown()
  unsubscribe()
})

void app.run()
