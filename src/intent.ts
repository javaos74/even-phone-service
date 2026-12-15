// "말로 하기": 자연어 한 문장을 동작(전화/문자/연락처/문자 검색)과 인자로 해석한다.
// Azure OpenAI Responses API(/openai/v1/responses)를 사용하고, 실패하면 정규식 파서로 대신 처리한다.
import { cleanMessageBody, cleanUtterance, extractName, extractPhoneNumber, extractSearchQuery } from './korean'

export type CommandAction = 'call' | 'sms' | 'find_contact' | 'search_sms' | 'unknown'

export interface ParsedCommand {
  action: CommandAction
  /** 받는 사람/찾을 사람 이름(조사 제거). 없으면 '' */
  recipient: string
  /** 말한 전화번호(숫자만). 없으면 '' */
  phoneNumber: string
  /** 보낼 문자 본문(다듬은 결과). 없으면 '' */
  message: string
  /** 문자 검색어. 없으면 '' */
  query: string
  /** 해석 경로: llm 또는 정규식(fallback) */
  source: 'llm' | 'fallback'
}

export interface NluSettings {
  url: string
  model: string
  apiKey: string
}

export function nluConfigured(s: NluSettings): boolean {
  return Boolean(s.url && s.apiKey)
}

// ───────────────────────────── LLM 호출 ─────────────────────────────

const COMMAND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'recipient', 'phoneNumber', 'message', 'query'],
  properties: {
    action: { type: 'string', enum: ['call', 'sms', 'find_contact', 'search_sms', 'unknown'] },
    recipient: { type: 'string' },
    phoneNumber: { type: 'string' },
    message: { type: 'string' },
    query: { type: 'string' },
  },
}

const MESSAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['message'],
  properties: { message: { type: 'string' } },
}

const POLISH_RULES = `문자 본문 다듬기 규칙:
- 사용자가 전하려는 내용만 남긴다. "~라고", "~이라고 전해줘", "문자 보내줘" 같은 지시 표현은 뺀다.
- 음성인식으로 생긴 띄어쓰기·맞춤법 오류를 고치고 자연스러운 한국어 문자 문장으로 다듬는다.
- 사실(시간, 장소, 숫자, 이름, 약속)은 바꾸거나 추가하지 않는다. 인사말·이모지·서명을 덧붙이지 않는다.
- 말투(반말/존댓말)는 사용자가 말한 그대로 유지한다.
- "6시 30분", "6시 반"처럼 사용자가 말한 시간 표현은 그대로 두고 숫자로 적는다.`

function commandSystemPrompt(now: Date): string {
  return `너는 스마트 안경용 한국어 전화·문자 비서의 명령 해석기다. 음성인식(STT)으로 받은 한 문장을 JSON으로 바꾼다.
현재 시각: ${formatNow(now)}

action:
- call: 전화 걸기 ("엄마한테 전화해줘", "010 1234 5678로 전화")
- sms: 문자 보내기 ("고운에게 늦는다고 문자 보내줘")
- find_contact: 연락처·전화번호 찾기 ("김철수 번호 알려줘")
- search_sms: 받은/보낸 문자 검색 ("택배 문자 찾아줘", "홍길동이 보낸 문자")
- unknown: 위 어디에도 해당하지 않음

필드 (해당 없으면 빈 문자열):
- recipient: 대상 사람 이름. 조사(에게, 한테, 께, 님, 씨)를 뗀다. 음성인식 오류로 "에게"가 "에서", "에"로 들릴 수 있으니 문맥상 받는 사람이면 이름만 남긴다. 관계 호칭(엄마, 아내 등)은 그대로 둔다.
- phoneNumber: 사람 대신 번호를 말했으면 숫자만 ("공일공"→"010").
- message: sms 일 때 보낼 본문. 본문을 말하지 않았으면 빈 문자열.
- query: search_sms 일 때 검색할 단어. 특정 사람이 보낸 문자를 찾으면 query 는 비우고 recipient 에 이름을 넣는다.

${POLISH_RULES}`
}

function formatNow(d: Date): string {
  const days = ['일', '월', '화', '수', '목', '금', '토']
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} (${days[d.getDay()]}) ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 설정 URL → Responses API 호출 URL.
 * - …/responses 가 들어간 전체 URL(api-version 쿼리 포함)은 그대로 사용
 * - https://<리소스>.openai.azure.com 또는 …/openai/v1 처럼 기본 주소만 주면 v1 경로를 붙인다
 */
export function responsesUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, '')
  if (/\/responses(\?|$)/.test(u)) return u
  if (/\/openai\/v1$/.test(u) || /\/v1$/.test(u)) return `${u}/responses`
  return `${u}/openai/v1/responses`
}

interface ResponsesOutput {
  status?: string
  incomplete_details?: { reason?: string } | null
  error?: { message?: string } | null
  output?: {
    type?: string
    content?: { type?: string; text?: string; refusal?: string }[]
  }[]
}

/**
 * Responses API(POST /openai/v1/responses) 호출 후 JSON 결과를 반환한다.
 * 요청: { model, instructions, input, text: { format: { type: 'json_schema', … } }, store: false }
 * 응답: output[] 중 type=message 항목의 content[type=output_text].text
 */
async function respondJson<T>(
  settings: NluSettings,
  instructions: string,
  input: string,
  schemaName: string,
  schema: object,
  timeoutMs = 20_000,
): Promise<T> {
  const url = responsesUrl(settings.url)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  // Azure OpenAI 는 api-key 헤더, 그 밖의 OpenAI 호환 서버는 Bearer 토큰
  if (/azure|cognitiveservices/i.test(new URL(url).hostname)) headers['api-key'] = settings.apiKey
  else headers.Authorization = `Bearer ${settings.apiKey}`

  const send = async (format: object) => {
    const body: Record<string, unknown> = {
      instructions,
      input: [{ role: 'user', content: input }],
      text: { format },
      // 문자 내용 등 개인 정보가 서버에 저장되지 않도록
      store: false,
    }
    // v1 엔드포인트는 model(=배포 이름)이 필요하다
    if (settings.model) body.model = settings.model
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      return await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal })
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw new Error('LLM 응답 시간 초과')
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  let res = await send({ type: 'json_schema', name: schemaName, strict: true, schema })
  let errText = ''
  if (res.status === 400) {
    // 구조화 출력(json_schema)을 지원하지 않는 모델이면 JSON 모드로 재시도
    errText = await res.text().catch(() => '')
    if (/text\.format|json_schema|response_format/i.test(errText)) {
      res = await send({ type: 'json_object' })
      errText = ''
    }
  }
  if (!res.ok) {
    const text = errText || (await res.text().catch(() => ''))
    let msg = text
    try {
      msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text
    } catch {
      /* JSON 아님 */
    }
    throw new Error(`LLM 오류 ${res.status}: ${msg.slice(0, 120)}`)
  }

  const data = (await res.json()) as ResponsesOutput
  if (data.error?.message) throw new Error(`LLM 오류: ${data.error.message.slice(0, 120)}`)
  if (data.status === 'incomplete') throw new Error(`LLM 응답 불완전: ${data.incomplete_details?.reason ?? '알 수 없음'}`)

  // reasoning 등 다른 항목은 건너뛰고 message 의 텍스트만 모은다
  let content = ''
  for (const item of data.output ?? []) {
    if (item.type !== 'message') continue
    for (const c of item.content ?? []) {
      if (c.type === 'refusal') throw new Error(`LLM 거부: ${(c.refusal ?? '').slice(0, 80)}`)
      if (c.type === 'output_text' && c.text) content += c.text
    }
  }
  try {
    return JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as T
  } catch {
    throw new Error('LLM 응답 해석 실패')
  }
}

const ACTIONS: CommandAction[] = ['call', 'sms', 'find_contact', 'search_sms', 'unknown']

/** 자연어 명령 해석(LLM). 실패하면 예외를 던진다. */
export async function parseCommandLlm(text: string, settings: NluSettings): Promise<ParsedCommand> {
  const raw = await respondJson<Partial<Record<keyof ParsedCommand, unknown>>>(
    settings,
    commandSystemPrompt(new Date()),
    text,
    'phone_command',
    COMMAND_SCHEMA,
  )
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const action = ACTIONS.includes(raw.action as CommandAction) ? (raw.action as CommandAction) : 'unknown'
  return {
    action,
    recipient: str(raw.recipient),
    phoneNumber: str(raw.phoneNumber).replace(/[^\d+]/g, ''),
    message: cleanMessageBody(str(raw.message)),
    query: str(raw.query),
    source: 'llm',
  }
}

/** 문자 본문만 다듬기(다시 말하기 할 때). 실패하면 예외를 던진다. */
export async function polishMessage(text: string, settings: NluSettings): Promise<string> {
  const raw = await respondJson<{ message?: unknown }>(
    settings,
    `음성인식으로 받은 문자 메시지 내용을 보낼 문장으로 다듬어 JSON {"message": "..."} 으로 돌려준다.\n\n${POLISH_RULES}`,
    text,
    'sms_body',
    MESSAGE_SCHEMA,
  )
  const message = typeof raw.message === 'string' ? cleanMessageBody(raw.message) : ''
  if (!message) throw new Error('다듬은 내용이 비어 있습니다')
  return message
}

// ───────────────────────────── 정규식 대체 파서 ─────────────────────────────

const PARTICLE = '(?:에게|한테|께|에서|에)'
const SMS_WORD = '(?:문자|메시지|메세지)'
const SEND_WORD = '(?:보내|전송|남겨|전해)'

/** LLM 을 쓸 수 없을 때의 간단한 해석. 본문은 다듬지 않고 지시 표현만 떼어낸다. */
export function parseCommandFallback(text: string): ParsedCommand {
  const body = cleanMessageBody(text).replace(/[.!?。]+$/, '')
  const plain = cleanUtterance(text)
  const empty: ParsedCommand = { action: 'unknown', recipient: '', phoneNumber: '', message: '', query: '', source: 'fallback' }

  const withTarget = (action: CommandAction, who: string, extra: Partial<ParsedCommand> = {}): ParsedCommand => {
    const number = extractPhoneNumber(who)
    return { ...empty, action, recipient: number ? '' : extractName(who), phoneNumber: number ?? '', ...extra }
  }

  // "고운에게 오늘 늦어 라고 문자 보내줘"
  let m = new RegExp(`^(.+?)\\s*${PARTICLE}\\s+(.+?)\\s*(?:이?라고|하고)\\s*(?:${SMS_WORD})?\\s*(?:좀\\s*)?${SEND_WORD}`).exec(body)
  if (m) return withTarget('sms', m[1], { message: m[2].trim() })

  // "고운에게 문자 보내줘 오늘 늦어"
  m = new RegExp(`^(.+?)\\s*${PARTICLE}\\s*${SMS_WORD}\\s*(?:좀\\s*)?${SEND_WORD}\\S*\\s*(.*)$`).exec(body)
  if (m) return withTarget('sms', m[1], { message: m[2].replace(/^(?:내용은?|이렇게)\s*/, '').trim() })

  if (new RegExp(`${SMS_WORD}.*(검색|찾아|보여)`).test(plain) || /(보낸|온|받은)\s*(문자|메시지)/.test(plain)) {
    return { ...empty, action: 'search_sms', query: extractSearchQuery(plain) }
  }
  if (/(전화|통화)/.test(plain)) return withTarget('call', plain)
  if (/(연락처|번호|전화번호).*(찾아|알려|검색|보여)/.test(plain)) {
    return { ...empty, action: 'find_contact', recipient: extractName(plain) }
  }
  return empty
}

/** LLM 이 설정돼 있으면 LLM, 실패하거나 없으면 정규식으로 해석 */
export async function parseCommand(
  text: string,
  settings: NluSettings,
  onFallback?: (reason: string) => void,
): Promise<ParsedCommand> {
  if (!nluConfigured(settings)) {
    onFallback?.('LLM 설정 없음')
    return parseCommandFallback(text)
  }
  try {
    return await parseCommandLlm(text, settings)
  } catch (err) {
    onFallback?.(err instanceof Error ? err.message : String(err))
    return parseCommandFallback(text)
  }
}
