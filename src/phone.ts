// G2 Bridge 앱(g2-bridge)의 phone 모듈 클라이언트.
// 휴대폰에서 실행 중인 브릿지 앱이 127.0.0.1:8765/v1/phone/… 으로 주소록·문자·전화 기능을 제공한다.
//
// 전화·문자는 브릿지가 2단계를 강제한다:
//   preview(번호/본문 확정, confirmId 발급) → 사용자가 안경에서 승인 → dial/send(confirmId)
// confirmId는 한 번만 쓸 수 있고 5분 뒤 만료된다.

export interface PhoneEntry {
  /** mobile | home | work | main | other | fax_* | 사용자 지정 라벨 */
  label: string
  number: string
}

export interface Contact {
  name: string
  phones: PhoneEntry[]
  /** name = 이름 일치, initials = 초성만 일치 (음성인식 오인식 보정) */
  match?: 'name' | 'initials'
}

/**
 * 초성 검색 방식. "ㅎㄱㄷ"처럼 초성으로 쓴 글자는 항상 비교한다.
 * auto: 이름 일치가 없을 때만 초성이 같은 이름도 ("구원" → 고운) / always: 항상 함께 / never: 쓰지 않음
 */
export type InitialsMode = 'auto' | 'always' | 'never'

export interface SmsMessage {
  number: string
  /** "yyyy-MM-dd HH:mm:ss" (휴대폰 현지 시각) */
  received: string
  body: string
  box: 'inbox' | 'sent' | string
}

export interface CallPreview {
  status: 'confirmation_required'
  phoneNumber: string
  confirmId: string
  expiresInMs: number
}

export interface SmsPreview {
  status: 'confirmation_required'
  to: string
  message: string
  parts: number
  confirmId: string
  expiresInMs: number
}

export interface CallResult {
  status: 'dialed'
  phoneNumber: string
}

export interface SmsResult {
  status: 'sent' | 'queued'
  to: string
  parts: number
  detail?: string
}

export interface PhoneModuleHealth {
  version: string
  enabled: boolean
  state: string
  message?: string
  permissions: Record<string, boolean>
}

/** 브릿지가 돌려준 오류 ({"error":{"code","message"}}) */
export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const TIMEOUT_MS = 15_000
const SEND_TIMEOUT_MS = 25_000 // 문자 발송은 통신사 결과를 최대 10초 기다린다
const HEALTH_TIMEOUT_MS = 3000

export class PhoneBridge {
  constructor(
    private url: string,
    private token: string,
  ) {}

  reconfigure(url: string, token: string) {
    this.url = url
    this.token = token
  }

  /** 브릿지와 phone 모듈 상태 (토큰 불필요) */
  async health(): Promise<PhoneModuleHealth> {
    const h = await this.request<{ version: string; modules?: Record<string, Omit<PhoneModuleHealth, 'version'>> }>(
      'GET', '/health', undefined, HEALTH_TIMEOUT_MS, false,
    )
    const phone = h.modules?.phone
    if (!phone) throw new Error('G2 Bridge 앱에 전화 기능이 없습니다. G2 Bridge를 최신 버전으로 설치하세요')
    return { version: h.version, ...phone }
  }

  async findContact(name: string, limit = 10, initials: InitialsMode = 'auto'): Promise<Contact[]> {
    const q = new URLSearchParams({ q: name, limit: String(limit), initials })
    const r = await this.request<{ contacts?: Contact[] }>('GET', `/v1/phone/contacts?${q}`)
    return Array.isArray(r.contacts) ? r.contacts : []
  }

  async searchSms(params: { query?: string; phoneNumber?: string; limit?: number }): Promise<SmsMessage[]> {
    const q = new URLSearchParams({ type: 'all', limit: String(params.limit ?? 20) })
    if (params.query) q.set('query', params.query)
    if (params.phoneNumber) q.set('phoneNumber', params.phoneNumber)
    const r = await this.request<{ messages?: SmsMessage[] }>('GET', `/v1/phone/sms?${q}`)
    return Array.isArray(r.messages) ? r.messages : []
  }

  /** 1단계: 번호를 정리하고 confirmId를 받는다 (발신하지 않음) */
  previewCall(phoneNumber: string): Promise<CallPreview> {
    return this.request('POST', '/v1/phone/call/preview', { phoneNumber })
  }

  /** 2단계: 사용자가 승인한 뒤 발신 */
  dial(confirmId: string): Promise<CallResult> {
    return this.request('POST', '/v1/phone/call/dial', { confirmId })
  }

  /** 1단계: 받는 번호와 본문을 확정하고 confirmId를 받는다 (보내지 않음) */
  previewSms(to: string, message: string): Promise<SmsPreview> {
    return this.request('POST', '/v1/phone/sms/preview', { to, message })
  }

  /** 2단계: 사용자가 승인한 뒤 발송 */
  sendSms(confirmId: string): Promise<SmsResult> {
    return this.request('POST', '/v1/phone/sms/send', { confirmId }, SEND_TIMEOUT_MS)
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = TIMEOUT_MS, auth = true): Promise<T> {
    if (auth && !this.token) throw new Error('브릿지 토큰이 없습니다. 휴대폰 [설정]에 G2 Bridge 앱의 토큰을 입력하세요')
    const headers: Record<string, string> = {}
    if (auth) headers['x-bridge-token'] = this.token
    if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8'

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    let res: Response
    try {
      res = await fetch(`${this.url.replace(/\/+$/, '')}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
        signal: ctrl.signal,
      })
    } catch (e) {
      if (ctrl.signal.aborted) throw new Error('G2 Bridge 앱 응답 시간 초과')
      throw new Error('G2 Bridge 앱에 연결할 수 없습니다. 휴대폰에서 G2 Bridge의 [시작]을 눌렀는지 확인하세요')
    } finally {
      clearTimeout(timer)
    }

    const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } }
    if (!res.ok) {
      const code = data.error?.code ?? `HTTP_${res.status}`
      throw new BridgeError(code, friendly(code, data.error?.message, res.status), res.status)
    }
    return data as T
  }
}

function friendly(code: string, message: string | undefined, status: number): string {
  switch (code) {
    case 'UNAUTHORIZED':
      return '브릿지 토큰이 맞지 않습니다. G2 Bridge 앱의 토큰을 [설정]에 다시 입력하세요'
    case 'MODULE_DISABLED':
      return 'G2 Bridge 앱에서 [전화·문자]를 켜세요'
    case 'PERMISSION_DENIED':
      return message ?? 'G2 Bridge 앱에서 권한을 허용하세요'
    case 'NOT_FOUND':
      return message ?? 'G2 Bridge 앱이 전화 기능을 지원하지 않습니다. 최신 버전을 설치하세요'
    default:
      return message ?? `브릿지 오류 (${status})`
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err ?? '알 수 없는 오류')
}
