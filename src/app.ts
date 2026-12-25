// 전화서비스 앱의 화면 흐름(메뉴 → 음성 입력 → G2 Bridge 호출 → 결과/확인).
import { AudioInputSource, OsEventTypeList, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import type { AppConfig } from './config'
import { byteLength, Glasses, MAX_ITEM_BYTES, MAX_LIST_ITEMS, truncate, truncateBytes } from './glasses'
import {
  cleanMessageBody,
  extractName,
  extractPhoneNumber,
  extractSearchQuery,
  formatPhone,
  phoneKey,
  phoneLabel,
} from './korean'
import { nluConfigured, parseCommand, polishMessage, type NluSettings, type ParsedCommand } from './intent'
import { errorMessage, PhoneBridge, type Contact, type InitialsMode, type SmsMessage } from './phone'
import { transcribeKorean, VoiceRecorder, type RecorderOptions } from './stt'
import * as ui from './ui'

const APP_TITLE = '전화서비스'
/** 문자 검색 결과 목록: BLE 전송량을 줄이기 위해 항목 수를 제한 */
const SMS_LIST_ITEMS = 10

const MENU = ['0. 말로 하기', '1. 주소록 찾기', '2. 전화걸기', '3. 문자 보내기', '4. 문자 검색']
const HINT_LIST = '탭: 선택 · 두 번 탭: 뒤로'

interface Handlers {
  onSelect?: (index: number) => void
  onTap?: () => void
  onBack?: () => void
  /** 텍스트 화면에서 위/아래로 밀기 (리스트 컨테이너는 펌웨어가 처리해 이벤트가 오지 않음) */
  onScroll?: (dir: 'up' | 'down') => void
}

interface Recipient {
  name?: string
  number: string
  label?: string
}

interface ComposeOptions {
  /** 미리 채운 본문(말로 하기에서 LLM 이 다듬은 내용). 있으면 첫 단계의 음성 입력을 건너뛴다 */
  initialBody?: string
  /** 다시 말하기 할 때 LLM 으로 본문을 다듬을지 */
  polish?: boolean
}

/** 이벤트 타입 읽기. CLICK(0)은 protobuf 에서 생략되므로 envelope 가 있을 때만 기본값 적용 */
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

export class PhoneServiceApp {
  private glasses: Glasses
  private phone: PhoneBridge
  private handlers: Handlers = {}
  private pendingCancel: (() => void) | null = null
  private recorder: VoiceRecorder | null = null
  private micOn = false
  private progressBusy = false
  private stopped = false
  /** 메인 메뉴에서 마지막으로 고른 항목 (돌아오면 그 자리에서 시작) */
  private menuIndex = 0

  constructor(
    private bridge: EvenAppBridge,
    private config: AppConfig,
  ) {
    this.glasses = new Glasses(bridge)
    this.phone = new PhoneBridge(config.bridgeUrl, config.bridgeToken)
  }

  updateConfig(config: AppConfig) {
    this.config = config
    this.phone.reconfigure(config.bridgeUrl, config.bridgeToken)
  }

  // ───────────────────────────── 메인 루프 ─────────────────────────────

  async run() {
    const flows = [
      () => this.commandFlow(),
      () => this.contactFlow(),
      () => this.callFlow(),
      () => this.smsSendFlow(),
      () => this.smsSearchFlow(),
    ]
    while (!this.stopped) {
      ui.setStatus('idle', '대기 중')
      // 메인 메뉴는 처음↔끝이 이어지도록(0에서 위로 → 4, 4에서 아래로 → 0) 직접 그리는 메뉴를 쓴다
      const idx = await this.chooseWrapped(APP_TITLE, MENU, this.menuIndex, '탭: 선택 · 두 번 탭: 종료', {
        // 첫 화면에서 두 번 탭 → 시스템 종료 확인 대화상자. 취소하면 그대로 남는다.
        onBack: () => void this.glasses.run(() => this.bridge.shutDownPageContainer(1)).catch(() => {}),
      })
      if (idx === null || this.stopped) continue
      this.menuIndex = idx
      try {
        await flows[idx]?.()
      } catch (err) {
        console.error(err)
        ui.setStatus('error', '오류')
        ui.log(`오류: ${errorMessage(err)}`)
        await this.message('오류', truncate(errorMessage(err), 300), '탭: 처음으로')
      }
    }
  }

  // ───────────────────────────── 1. 주소록 찾기 ─────────────────────────────

  private async contactFlow(givenName?: string) {
    const header = '주소록 찾기'
    let name = givenName?.trim() ?? ''
    if (!name) {
      const spoken = await this.listen(header, '찾을 이름을 말하세요', '사람 이름')
      if (spoken === null) return
      name = extractName(spoken)
    }

    const contacts = await this.busy(header, `"${name}" 검색 중…`, () => this.searchContacts(name))
    if (contacts.length === 0) {
      await this.message(header, `"${name}"\n\n일치하는 연락처가 없습니다.`, '탭: 처음으로')
      return
    }

    while (true) {
      const items = contacts.map(c => {
        const first = c.phones[0]
        if (!first) return `${c.name}  (번호 없음)`
        const more = c.phones.length > 1 ? ` 외 ${c.phones.length - 1}` : ''
        return `${c.name}  ${formatPhone(first.number)}${more}`
      })
      const i = await this.choose(`${header}: ${name} (${contacts.length}건)`, items)
      if (i === null) return
      const finished = await this.contactDetail(contacts[i])
      if (finished) return
    }
  }

  /** 연락처 상세 → 전화/문자 바로가기. 작업을 끝까지 수행했으면 true */
  private async contactDetail(c: Contact): Promise<boolean> {
    if (c.phones.length === 0) {
      await this.message(c.name, '등록된 전화번호가 없습니다.', '탭: 돌아가기')
      return false
    }
    const actions: { label: string; run: () => Promise<boolean> }[] = []
    for (const p of c.phones) {
      const label = phoneLabel(p.label)
      const suffix = label ? ` (${label})` : ''
      const target: Recipient = { name: c.name, number: p.number, label }
      actions.push({ label: `전화 걸기  ${formatPhone(p.number)}${suffix}`, run: () => this.confirmCall(target) })
      actions.push({ label: `문자 보내기  ${formatPhone(p.number)}${suffix}`, run: () => this.composeSms(target) })
    }
    const i = await this.choose(c.name, actions.slice(0, MAX_LIST_ITEMS).map(a => a.label))
    if (i === null) return false
    return actions[i].run()
  }

  // ───────────────────────────── 2. 전화걸기 ─────────────────────────────

  private async callFlow() {
    const target = await this.pickRecipient('전화걸기', '누구에게 전화할까요?\n이름 또는 전화번호를 말하세요')
    if (target) await this.confirmCall(target)
  }

  private async confirmCall(target: Recipient): Promise<boolean> {
    const header = '전화걸기'
    // 브릿지의 2단계 규칙: preview로 번호 확정·confirmId 발급 → 사용자 승인 → dial(confirmId)
    const preview = await this.busy(header, '번호 확인 중…', () => this.phone.previewCall(target.number))
    const number = preview.phoneNumber || target.number
    const who = target.name ? `${target.name}\n` : ''
    const ok = await this.message(header, `${who}${formatPhone(number)}\n\n이 번호로 전화를 걸까요?`, '탭: 전화 걸기 · 두 번 탭: 취소')
    if (!ok) return false

    const result = await this.busy(header, '전화 거는 중…', () => this.phone.dial(preview.confirmId))
    ui.log(`전화 발신: ${target.name ?? ''} ${formatPhone(number)} (${result.status})`)
    await this.message(header, `${who}${formatPhone(number)}\n\n전화를 걸었습니다.\n휴대폰에서 통화를 진행하세요.`, '탭: 처음으로')
    return true
  }

  // ───────────────────────────── 3. 문자 보내기 ─────────────────────────────

  private async smsSendFlow() {
    const target = await this.pickRecipient('문자 보내기', '누구에게 보낼까요?\n이름 또는 전화번호를 말하세요')
    if (target) await this.composeSms(target)
  }

  private async composeSms(target: Recipient, opts: ComposeOptions = {}): Promise<boolean> {
    const header = '문자 보내기'
    const who = target.name ? `${target.name} (${formatPhone(target.number)})` : formatPhone(target.number)
    let prefilled = opts.initialBody?.trim() || ''

    while (true) {
      let body = prefilled
      prefilled = ''
      if (!body) {
        const spoken = await this.listen(header, `받는 사람: ${who}\n보낼 내용을 말하세요`, '문자 메시지 내용', {
          silenceMs: 1800,
          maxMs: 30_000,
        })
        if (spoken === null) return false
        body = cleanMessageBody(spoken)
        if (opts.polish && nluConfigured(this.nlu)) {
          const raw = body
          body = await this.busy(header, '문장 다듬는 중…', () => polishMessage(raw, this.nlu)).catch(err => {
            ui.log(`다듬기 실패, 원문 사용: ${errorMessage(err)}`)
            return raw
          })
          if (body !== raw) ui.log(`다듬은 문자: ${body}`)
        }
      }

      // 브릿지가 받는 번호와 본문을 확정하고 confirmId를 발급한다 (보내지 않음)
      const preview = await this.busy(header, '내용 확인 중…', () => this.phone.previewSms(target.number, body))
      const to = preview.to || target.number
      const shownWho = target.name ? `${target.name} (${formatPhone(to)})` : formatPhone(to)

      const seen = await this.message(header, `받는 사람: ${shownWho}\n\n${body}`, '탭: 다음 · 두 번 탭: 취소')
      if (!seen) return false

      const choice = await this.choose(`${header}: ${shownWho}`, ['보내기', '다시 말하기', '취소'])
      if (choice === 1) continue
      if (choice !== 0) return false

      const result = await this.busy(header, '보내는 중…', () => this.phone.sendSms(preview.confirmId))
      ui.log(`문자 발송: ${shownWho} "${truncate(body, 30)}" (${result.status})`)
      await this.message(header, `받는 사람: ${shownWho}\n\n문자를 보냈습니다.`, '탭: 처음으로')
      return true
    }
  }

  // ───────────────────────────── 4. 문자 검색 ─────────────────────────────

  private async smsSearchFlow(given?: string) {
    const header = '문자 검색'
    let spoken = given?.trim() ?? ''
    if (!spoken) {
      const heard = await this.listen(header, '검색할 단어나\n보낸 사람 이름을 말하세요', '문자 검색어 또는 사람 이름')
      if (heard === null) return
      spoken = heard
    }

    const number = extractPhoneNumber(spoken)
    const query = number ?? (given ? spoken : extractSearchQuery(spoken))

    const { messages, names } = await this.busy(header, `"${query}" 검색 중…`, async () => {
      const names = new Map<string, string>()
      const found: SmsMessage[] = []

      if (number) {
        found.push(...(await this.phone.searchSms({ phoneNumber: number })))
      } else {
        // 키워드(본문) 검색 + 같은 이름의 연락처가 있으면 그 번호로도 검색.
        // 초성만 같은 연락처까지 넣으면 "택배" → ㅌㅂ 연락처들의 문자가 섞이므로 이름 일치만 쓴다
        found.push(...(await this.phone.searchSms({ query })))
        const contacts = await this.searchContacts(query, 5, 'never').catch(() => [] as Contact[])
        const numbers = contacts.flatMap(c => c.phones.map(p => ({ name: c.name, number: p.number }))).slice(0, 5)
        numbers.forEach(n => names.set(phoneKey(n.number), n.name))
        const byNumber = await Promise.all(numbers.map(n => this.phone.searchSms({ phoneNumber: n.number })))
        byNumber.forEach(list => found.push(...list))
      }

      const seen = new Set<string>()
      const unique = found.filter(m => {
        const k = `${phoneKey(m.number)}|${m.received}|${m.body}`
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      unique.sort((a, b) => String(b.received).localeCompare(String(a.received)))
      return { messages: unique.slice(0, SMS_LIST_ITEMS), names }
    })

    if (messages.length === 0) {
      await this.message(header, `"${query}"\n\n검색된 문자가 없습니다.`, '탭: 처음으로')
      return
    }

    const nameOf = (m: SmsMessage) => names.get(phoneKey(m.number))
    const whoOf = (m: SmsMessage) => nameOf(m) ?? formatPhone(m.number || '알 수 없음')
    // 안경으로 보내는 양을 줄인다: 문자 내용을 앞에, 보낸 사람은 뒤에 짧게. 전문은 상세 화면에서
    const itemOf = (m: SmsMessage) => {
      const suffix = ` · ${truncateBytes(whoOf(m), 20)}`
      const body = m.body.replace(/\s+/g, ' ').trim() || '(내용 없음)'
      return truncateBytes(body, MAX_ITEM_BYTES - byteLength(suffix)) + suffix
    }
    while (true) {
      const i = await this.choose(`${header}: ${query} (${messages.length}건)`, messages.map(itemOf))
      if (i === null) return
      const m = messages[i]
      if (await this.smsDetail(m, whoOf(m), nameOf(m))) return
    }
  }

  /** 문자 내용 보기 → 탭하면 보낸(받는) 사람에게 전화 걸기/문자 보내기. 작업을 끝까지 수행했으면 true */
  private async smsDetail(m: SmsMessage, who: string, name?: string): Promise<boolean> {
    const header = '문자 검색'
    const dir = m.box === 'sent' ? '보낸 문자' : '받은 문자'
    const number = dialableNumber(m.number)
    const body = `${dir} · ${who}\n${m.received}\n\n${m.body}`
    while (true) {
      const tapped = await this.message(header, body, number ? '탭: 전화·문자 · 두 번 탭: 목록으로' : '탭: 목록으로')
      if (!tapped || !number) return false
      const target: Recipient = { name, number }
      const actions = [
        { label: `전화 걸기  ${formatPhone(number)}`, run: () => this.confirmCall(target) },
        { label: `문자 보내기  ${formatPhone(number)}`, run: () => this.composeSms(target) },
        { label: '목록으로', run: async () => false },
      ]
      const k = await this.choose(who, actions.map(a => a.label))
      if (k === null) continue // 두 번 탭: 문자 내용으로 돌아감
      if (k === actions.length - 1) return false
      if (await actions[k].run()) return true
    }
  }


  // ───────────────────────────── 공통 단계 ─────────────────────────────

  /** 음성으로 받는 사람을 정한다(번호 직접 말하기 또는 연락처 검색 후 선택). */
  private async pickRecipient(header: string, prompt: string): Promise<Recipient | null> {
    while (true) {
      const spoken = await this.listen(header, prompt, '사람 이름 또는 전화번호')
      if (spoken === null) return null

      const number = extractPhoneNumber(spoken)
      if (number) return { number }

      const found = await this.findRecipient(header, extractName(spoken))
      if (found !== undefined) return found
    }
  }

  /**
   * 이름으로 받는 사람 찾기. 하나면 바로, 여러 개면 목록에서 선택.
   * 선택/취소 결과(Recipient | null)를 반환하고, 못 찾아서 다시 말하기를 고르면 undefined.
   */
  private async findRecipient(header: string, name: string): Promise<Recipient | null | undefined> {
    const contacts = await this.busy(header, `"${name}" 검색 중…`, () => this.searchContacts(name))
    const options: Recipient[] = contacts.flatMap(c =>
      c.phones.map(p => ({ name: c.name, number: p.number, label: phoneLabel(p.label) })),
    )

    if (options.length === 0) {
      const retry = await this.message(header, `"${name}"\n\n전화번호가 있는 연락처를 찾지 못했습니다.`, '탭: 다시 말하기 · 두 번 탭: 취소')
      return retry ? undefined : null
    }
    if (options.length === 1) return options[0]

    const items = options.map(o => `${o.name}  ${formatPhone(o.number)}${o.label ? ` (${o.label})` : ''}`)
    const i = await this.choose(`${header}: ${name}`, items)
    return i === null ? null : options[i]
  }

  // ───────────────────────────── 0. 말로 하기 ─────────────────────────────

  private get nlu(): NluSettings {
    return { url: this.config.nluUrl, model: this.config.nluModel, apiKey: this.config.nluApiKey }
  }

  /** 자연어 한 문장 → 동작 해석 → 기존 흐름으로 연결. 실제 발신/발송은 항상 안경에서 확인 후 실행 */
  private async commandFlow() {
    const header = '말로 하기'
    while (true) {
      const spoken = await this.listen(
        header,
        '무엇을 할까요?\n예) 고운에게 6시 반쯤 도착한다고 문자 보내줘',
        '전화, 문자 보내기, 연락처 찾기, 문자 검색 요청',
        { silenceMs: 1800, maxMs: 30_000 },
      )
      if (spoken === null) return

      const cmd = await this.busy(header, '요청 이해하는 중…', () =>
        parseCommand(spoken, this.nlu, reason => ui.log(`LLM 사용 불가, 규칙 기반 해석: ${reason}`)),
      )
      ui.log(`해석(${cmd.source}): ${describeCommand(cmd)}`)

      if (cmd.action === 'unknown') {
        const retry = await this.message(
          header,
          `"${truncate(spoken, 80)}"\n\n요청을 이해하지 못했습니다.\n전화, 문자, 연락처 찾기, 문자 검색을 말해 주세요.`,
          '탭: 다시 말하기 · 두 번 탭: 취소',
        )
        if (!retry) return
        continue
      }
      await this.runCommand(cmd)
      return
    }
  }

  private async runCommand(cmd: ParsedCommand) {
    switch (cmd.action) {
      case 'find_contact':
        if (cmd.recipient) return this.contactFlow(cmd.recipient)
        return this.contactFlow()

      case 'search_sms':
        return this.smsSearchFlow(cmd.query || cmd.recipient || cmd.phoneNumber)

      case 'call': {
        const target = await this.resolveTarget('전화걸기', cmd, '누구에게 전화할까요?')
        if (target) await this.confirmCall(target)
        return
      }

      case 'sms': {
        const target = await this.resolveTarget('문자 보내기', cmd, '누구에게 보낼까요?')
        // 말로 하기에서는 다듬은 본문을 미리보기로 보여주고, 다시 말하기도 다듬어서 보여준다
        if (target) await this.composeSms(target, { initialBody: cmd.message, polish: true })
        return
      }
    }
  }

  /** 해석된 이름/번호로 받는 사람 확정. 없거나 못 찾으면 음성으로 다시 묻는다 */
  private async resolveTarget(header: string, cmd: ParsedCommand, ask: string): Promise<Recipient | null> {
    const number = cmd.phoneNumber && /^\+?\d{3,15}$/.test(cmd.phoneNumber) ? cmd.phoneNumber : null
    if (number) return { number }
    if (cmd.recipient) {
      const found = await this.findRecipient(header, cmd.recipient)
      if (found !== undefined) return found
    }
    return this.pickRecipient(header, `${ask}\n이름 또는 전화번호를 말하세요`)
  }

  private async searchContacts(name: string, limit = 10, initials: InitialsMode = 'auto'): Promise<Contact[]> {
    // 브릿지가 공백을 무시하고 비교하므로("홍 길동" = "홍길동") 다시 검색할 필요가 없다
    return this.phone.findContact(name, limit, initials)
  }

  /**
   * 음성 입력 1회. 인식된 문장을 반환하고, 사용자가 취소(두 번 탭)하면 null.
   * 인식 실패 시 재시도 화면을 보여준다.
   */
  private async listen(header: string, prompt: string, hint: string, opts: RecorderOptions = {}): Promise<string | null> {
    if (!this.config.sttApiKey) {
      await this.message(header, 'OpenRouter API 키가 없습니다.\n휴대폰 앱의 [설정]에서 입력하세요.', '탭: 처음으로')
      return null
    }

    while (true) {
      const rec = await this.record(header, prompt, opts)
      if (!rec) return null

      if (!rec.hadSpeech) {
        const retry = await this.message(header, '음성이 감지되지 않았습니다.', '탭: 다시 말하기 · 두 번 탭: 취소')
        if (!retry) return null
        continue
      }

      let text = ''
      try {
        text = await this.busy(header, '인식 중…', () =>
          transcribeKorean(rec.pcm, { url: this.config.sttUrl, model: this.config.sttModel, apiKey: this.config.sttApiKey }, hint),
        )
      } catch (err) {
        ui.log(`STT 오류: ${errorMessage(err)}`)
        const retry = await this.message(header, `음성인식 실패\n${truncate(errorMessage(err), 200)}`, '탭: 다시 말하기 · 두 번 탭: 취소')
        if (!retry) return null
        continue
      }

      if (!text) {
        const retry = await this.message(header, '말씀을 알아듣지 못했습니다.', '탭: 다시 말하기 · 두 번 탭: 취소')
        if (!retry) return null
        continue
      }
      ui.log(`인식: ${text}`)
      return text
    }
  }

  /** 마이크를 켜고 발화가 끝날 때까지 녹음. 취소 시 null */
  private async record(header: string, prompt: string, opts: RecorderOptions) {
    this.cancelPending()
    const base = `${prompt}\n\n`
    const footer = '말을 멈추면 자동 인식 · 탭: 바로 인식 · 두 번 탭: 취소'
    if (!(await this.glasses.showText(header, `${base}● 듣는 중…`, footer))) throw new Error('화면 표시 실패')
    ui.setMirror(`[${header}]\n${base}● 듣는 중…`)
    ui.setStatus('listening', '듣는 중')

    const recorder = new VoiceRecorder({
      ...opts,
      onProgress: p => this.showLevel(base, p.level, p.elapsedMs, p.speaking),
    })
    this.recorder = recorder
    this.handlers = {
      onTap: () => recorder.stop('manual'),
      onBack: () => recorder.stop('cancel'),
    }
    this.pendingCancel = () => recorder.stop('cancel')

    try {
      await this.setMic(true)
    } catch (err) {
      recorder.stop('cancel')
      this.recorder = null
      throw new Error(`마이크를 켤 수 없습니다: ${errorMessage(err)}`)
    }

    const rec = await recorder.result
    this.recorder = null
    this.handlers = {}
    this.pendingCancel = null
    await this.setMic(false).catch(() => {})
    ui.setStatus('working', '처리 중')
    return rec.reason === 'cancel' ? null : rec
  }

  private showLevel(base: string, level: number, elapsedMs: number, speaking: boolean) {
    // 이전 갱신이 끝나지 않았으면 건너뜀(BLE 큐 적체 방지)
    if (this.progressBusy) return
    this.progressBusy = true
    const filled = Math.max(0, Math.min(12, Math.round((Math.log10(Math.max(level, 1)) - 2) * 6)))
    const bar = '━'.repeat(filled) + '─'.repeat(12 - filled)
    const sec = Math.floor(elapsedMs / 1000)
    void this.glasses
      .updateBody(`${base}${speaking ? '●' : '○'} 듣는 중  ${bar}  ${sec}초`)
      .finally(() => (this.progressBusy = false))
  }

  private async setMic(on: boolean) {
    if (this.micOn === on) return
    if (on) {
      // 안경 마이크: createStartUpPageContainer 성공 이후에만 사용 가능
      await this.glasses.run(() => this.bridge.audioControl(true, AudioInputSource.Glasses))
      this.micOn = true
    } else {
      this.micOn = false
      await this.glasses.run(() => this.bridge.audioControl(false))
    }
  }

  /** 진행 중 화면을 표시하고 작업을 실행 */
  private async busy<T>(header: string, text: string, fn: () => Promise<T>): Promise<T> {
    this.cancelPending()
    this.handlers = {}
    ui.setStatus('working', '처리 중')
    ui.setMirror(`[${header}]\n${text}`)
    await this.glasses.showText(header, text, ' ')
    return fn()
  }

  /** 리스트 선택. 두 번 탭(뒤로)이면 null */
  private choose(header: string, items: string[], footer = HINT_LIST, override: Handlers = {}): Promise<number | null> {
    this.cancelPending()
    return new Promise(resolve => {
      let done = false
      const finish = (v: number | null) => {
        if (done) return
        done = true
        this.handlers = {}
        this.pendingCancel = null
        resolve(v)
      }
      this.pendingCancel = () => finish(null)
      ui.setMirror(`[${header}]\n${items.map(i => `· ${i}`).join('\n')}`)
      void this.glasses.showList(header, items, footer).then(ok => {
        if (done) return
        if (!ok) {
          console.error('리스트 화면 표시 실패')
          ui.setStatus('error', '화면 표시 실패')
        }
        this.handlers = {
          onSelect: i => finish(Math.min(Math.max(i, 0), items.length - 1)),
          onBack: () => finish(null),
          ...override,
        }
      })
    })
  }

  /**
   * 처음과 끝이 이어지는 선택 메뉴. 리스트 컨테이너는 위/아래 이동을 펌웨어가 처리해 앱에 이벤트가 오지 않고
   * 선택 위치도 정할 수 없으므로, 텍스트 화면에 ▶ 표시를 그리고 위/아래 밀기를 직접 처리한다.
   * 탭 → 선택한 번호, 두 번 탭(뒤로) → null
   */
  private chooseWrapped(
    header: string,
    items: string[],
    start = 0,
    footer = HINT_LIST,
    override: Handlers = {},
  ): Promise<number | null> {
    this.cancelPending()
    const n = items.length
    let index = Math.min(Math.max(start, 0), n - 1)
    const body = () => items.map((item, i) => `${i === index ? '▶' : '    '} ${item}`).join('\n')
    return new Promise(resolve => {
      let done = false
      const finish = (v: number | null) => {
        if (done) return
        done = true
        this.handlers = {}
        this.pendingCancel = null
        resolve(v)
      }
      this.pendingCancel = () => finish(null)
      ui.setMirror(`[${header}]\n${body()}`)
      void this.glasses.showText(header, body(), footer).then(ok => {
        if (done) return
        if (!ok) {
          console.error('메뉴 화면 표시 실패')
          ui.setStatus('error', '화면 표시 실패')
        }
        this.handlers = {
          onScroll: dir => {
            index = (index + (dir === 'up' ? -1 : 1) + n) % n
            ui.setMirror(`[${header}]\n${body()}`)
            void this.glasses.updateBody(body())
          },
          onTap: () => finish(index),
          onBack: () => finish(null),
          ...override,
        }
      })
    })
  }

  /** 텍스트 안내 화면. 탭 → true, 두 번 탭 → false */
  private message(header: string, body: string, footer: string): Promise<boolean> {
    this.cancelPending()
    return new Promise(resolve => {
      let done = false
      const finish = (v: boolean) => {
        if (done) return
        done = true
        this.handlers = {}
        this.pendingCancel = null
        resolve(v)
      }
      this.pendingCancel = () => finish(false)
      ui.setMirror(`[${header}]\n${body}\n\n(${footer})`)
      void this.glasses.showText(header, body, footer).then(() => {
        if (done) return
        this.handlers = { onTap: () => finish(true), onBack: () => finish(false) }
      })
    })
  }

  private cancelPending() {
    const c = this.pendingCancel
    this.pendingCancel = null
    c?.()
  }

  // ───────────────────────────── 이벤트 처리 ─────────────────────────────

  handleEvent(event: EvenHubEvent) {
    const pcm = event.audioEvent?.audioPcm
    if (pcm) this.recorder?.push(pcm)

    const sysType = eventTypeOf(event.sysEvent)
    const textType = eventTypeOf(event.textEvent)
    const listType = eventTypeOf(event.listEvent)

    if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
      this.shutdown()
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
      // 백그라운드로 가면 녹음 취소(마이크가 켜진 채 남지 않도록)
      this.recorder?.stop('cancel')
      return
    }

    if (
      sysType === OsEventTypeList.DOUBLE_CLICK_EVENT ||
      textType === OsEventTypeList.DOUBLE_CLICK_EVENT ||
      listType === OsEventTypeList.DOUBLE_CLICK_EVENT
    ) {
      this.handlers.onBack?.()
      return
    }

    // 텍스트 화면에서 위/아래로 밀기
    if (textType === OsEventTypeList.SCROLL_TOP_EVENT || sysType === OsEventTypeList.SCROLL_TOP_EVENT) {
      this.handlers.onScroll?.('up')
      return
    }
    if (textType === OsEventTypeList.SCROLL_BOTTOM_EVENT || sysType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      this.handlers.onScroll?.('down')
      return
    }

    if (event.listEvent && listType === OsEventTypeList.CLICK_EVENT) {
      this.handlers.onSelect?.(event.listEvent.currentSelectItemIndex ?? 0)
      return
    }

    if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
      this.handlers.onTap?.()
    }
  }

  shutdown() {
    if (this.stopped) return
    this.stopped = true
    this.recorder?.stop('cancel')
    this.cancelPending()
    if (this.micOn) {
      this.micOn = false
      void this.bridge.audioControl(false)
    }
  }
}

/** "2024-05-01 13:45" → "05/01" (오늘이면 시:분) */
/** 전화/문자를 보낼 수 있는 번호면 그대로, 아니면(발신자 이름·빈 값) 빈 문자열 */
function dialableNumber(n: string | undefined): string {
  const v = (n ?? '').trim()
  return v.replace(/\D/g, '').length >= 3 && /^[+\d\s()-]+$/.test(v) ? v : ''
}

/** 기록용 해석 결과 요약 */
function describeCommand(c: ParsedCommand): string {
  const parts: string[] = [c.action]
  if (c.recipient) parts.push(`대상=${c.recipient}`)
  if (c.phoneNumber) parts.push(`번호=${c.phoneNumber}`)
  if (c.query) parts.push(`검색어=${c.query}`)
  if (c.message) parts.push(`본문="${c.message}"`)
  return parts.join(' ')
}
