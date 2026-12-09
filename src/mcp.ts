// 휴대폰(Termux)에서 동작하는 전화/문자 MCP 서버(server.mjs)용 클라이언트.
// Streamable HTTP 전송을 사용한다.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export interface PhoneEntry {
  label: string
  number: string
}

export interface Contact {
  name: string
  phones: PhoneEntry[]
}

export interface SmsMessage {
  number: string
  received: string
  body: string
  box: string
}

export interface CallPreview {
  status: 'confirmation_required' | 'dialed'
  phoneNumber: string
  detail?: string
}

export interface SmsPreview {
  status: 'confirmation_required' | 'sent'
  to: string
  message?: string
  detail?: string
}

const CALL_TIMEOUT_MS = 25_000

export class PhoneMcp {
  private client: Client | null = null
  private connecting: Promise<Client> | null = null

  constructor(
    private url: string,
    private token: string,
  ) {}

  reconfigure(url: string, token: string) {
    if (url === this.url && token === this.token) return
    this.url = url
    this.token = token
    void this.close()
  }

  async close() {
    const c = this.client
    this.client = null
    this.connecting = null
    try {
      await c?.close()
    } catch {
      /* 무시 */
    }
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client
    if (this.connecting) return this.connecting

    this.connecting = (async () => {
      const headers: Record<string, string> = {}
      if (this.token) headers.Authorization = `Bearer ${this.token}`
      const transport = new StreamableHTTPClientTransport(new URL(this.url), {
        requestInit: { headers },
      })
      const client = new Client({ name: 'g2-phone-service', version: '0.1.0' })
      await client.connect(transport)
      transport.onclose = () => {
        if (this.client === client) this.client = null
      }
      this.client = client
      return client
    })()

    try {
      return await this.connecting
    } finally {
      this.connecting = null
    }
  }

  private async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    let lastError: unknown
    // 세션이 만료(서버 재시작 등)되면 한 번 재연결 후 재시도
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const client = await this.connect()
        const result = await client.callTool({ name, arguments: args }, undefined, {
          timeout: CALL_TIMEOUT_MS,
        })
        const content = (result.content ?? []) as { type: string; text?: string }[]
        const text = content.find(c => c.type === 'text')?.text ?? ''
        if (result.isError) throw new McpToolError(text || `${name} 실행 실패`)
        try {
          return JSON.parse(text) as T
        } catch {
          throw new McpToolError(`${name} 응답 해석 실패`)
        }
      } catch (err) {
        if (err instanceof McpToolError) throw err
        lastError = err
        await this.close()
      }
    }
    throw new Error(`MCP 서버 연결 실패: ${errorMessage(lastError)}`)
  }

  async findContact(name: string, limit = 10): Promise<Contact[]> {
    const r = await this.callTool<{ contacts?: Contact[] }>('find_contact', { name, limit })
    return Array.isArray(r.contacts) ? r.contacts : []
  }

  async searchSms(params: { query?: string; phoneNumber?: string; limit?: number }): Promise<SmsMessage[]> {
    const args: Record<string, unknown> = { type: 'all', limit: params.limit ?? 20 }
    if (params.query) args.query = params.query
    if (params.phoneNumber) args.phoneNumber = params.phoneNumber
    const r = await this.callTool<{ messages?: SmsMessage[] }>('search_sms', args)
    return Array.isArray(r.messages) ? r.messages : []
  }

  /** confirm=false 이면 서버가 정규화한 번호로 미리보기만 반환한다. */
  makeCall(phoneNumber: string, confirm: boolean): Promise<CallPreview> {
    return this.callTool<CallPreview>('make_call', { phoneNumber, confirm })
  }

  /** confirm=false 이면 발송하지 않고 미리보기만 반환한다. */
  sendSms(to: string, message: string, confirm: boolean): Promise<SmsPreview> {
    return this.callTool<SmsPreview>('send_sms', { to, message, confirm })
  }
}

export class McpToolError extends Error {}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err ?? '알 수 없는 오류')
}
