// G2 화면 렌더링 헬퍼 (576x288).
// - createStartUpPageContainer 는 최초 1회만, 이후는 rebuildPageContainer
// - 텍스트만 바뀌면 textContainerUpgrade (깜빡임 없음)
// - 모든 브리지 호출은 직렬화 + 타임아웃 (동시 호출 시 BLE 연결이 불안정해질 수 있음)
import {
  CreateStartUpPageContainer,
  ListContainerProperty,
  ListItemContainerProperty,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'

const W = 576
const HEADER_H = 40
const FOOTER_H = 40
const BODY_Y = HEADER_H + 2
const BODY_H = 288 - BODY_Y - FOOTER_H - 2

const ID_HEADER = 1
const ID_MAIN = 2
const ID_FOOTER = 3
const NAME_HEADER = 'header'
const NAME_LIST = 'list'
const NAME_BODY = 'body'
const NAME_FOOTER = 'footer'

/**
 * 리스트 항목 제한: 최대 20개, 항목당 63 바이트(UTF-8).
 * 64바이트 이상이면 페이지 전체가 거부된다(시뮬레이터 실측, 한글은 글자당 3바이트 → 약 21자).
 */
export const MAX_LIST_ITEMS = 20
export const MAX_ITEM_BYTES = 63
/** 텍스트 컨테이너 생성/재구성 시 최대 1000자 */
const MAX_TEXT_CHARS = 1000

export function truncate(s: string, max: number): string {
  const chars = [...s]
  return chars.length <= max ? s : chars.slice(0, max - 1).join('') + '…'
}

const encoder = new TextEncoder()
export function byteLength(s: string): number {
  return encoder.encode(s).length
}

/** UTF-8 바이트 기준으로 자른다(말줄임표 3바이트 포함) */
export function truncateBytes(s: string, maxBytes: number): string {
  if (byteLength(s) <= maxBytes) return s
  let out = ''
  let used = 0
  for (const ch of s) {
    const b = byteLength(ch)
    if (used + b > maxBytes - 3) break
    out += ch
    used += b
  }
  return out.trimEnd() + '…'
}

type PageKind = 'list' | 'text'

export class Glasses {
  private started = false
  private queue: Promise<unknown> = Promise.resolve()
  private page: PageKind | null = null

  constructor(private bridge: EvenAppBridge) {}

  /** 브리지 호출 직렬화 + 개별 타임아웃 */
  run<T>(fn: () => Promise<T>, timeoutMs = 6000): Promise<T> {
    const task = this.queue.then(() => withTimeout(fn(), timeoutMs))
    this.queue = task.catch(() => undefined)
    return task
  }

  async showList(header: string, items: string[], footer: string): Promise<boolean> {
    const names = items.slice(0, MAX_LIST_ITEMS).map(i => truncateBytes(i, MAX_ITEM_BYTES))
    if (names.length === 0) names.push(' ')
    const list = new ListContainerProperty({
      xPosition: 0,
      yPosition: BODY_Y,
      width: W,
      height: BODY_H,
      borderWidth: 0,
      borderColor: 5,
      paddingLength: 2,
      containerID: ID_MAIN,
      containerName: NAME_LIST,
      isEventCapture: 1,
      itemContainer: new ListItemContainerProperty({
        itemCount: names.length,
        itemWidth: 0,
        isItemSelectBorderEn: 1,
        itemName: names,
      }),
    })
    const ok = await this.render({
      textObject: [headerText(header), footerText(footer)],
      listObject: [list],
    })
    if (ok) this.page = 'list'
    return ok
  }

  async showText(header: string, body: string, footer: string): Promise<boolean> {
    const bodyText = new TextContainerProperty({
      xPosition: 0,
      yPosition: BODY_Y,
      width: W,
      height: BODY_H,
      borderWidth: 0,
      borderColor: 5,
      paddingLength: 6,
      containerID: ID_MAIN,
      containerName: NAME_BODY,
      content: truncate(body || ' ', MAX_TEXT_CHARS),
      isEventCapture: 1,
    })
    const ok = await this.render({
      textObject: [headerText(header), bodyText, footerText(footer)],
    })
    if (ok) this.page = 'text'
    return ok
  }

  /** 현재 텍스트 페이지의 본문만 갱신(깜빡임 없음). 텍스트 페이지가 아니면 무시. */
  async updateBody(body: string): Promise<void> {
    if (this.page !== 'text') return
    await this.run(() =>
      this.bridge.textContainerUpgrade(
        new TextContainerUpgrade({
          containerID: ID_MAIN,
          containerName: NAME_BODY,
          content: truncate(body || ' ', 2000),
          contentOffset: 0,
          contentLength: 0,
        }),
      ),
    ).catch(err => console.warn('updateBody 실패', err))
  }

  async updateFooter(footer: string): Promise<void> {
    if (!this.page) return
    await this.run(() =>
      this.bridge.textContainerUpgrade(
        new TextContainerUpgrade({
          containerID: ID_FOOTER,
          containerName: NAME_FOOTER,
          content: footer || ' ',
          contentOffset: 0,
          contentLength: 0,
        }),
      ),
    ).catch(err => console.warn('updateFooter 실패', err))
  }

  private async render(parts: {
    textObject: TextContainerProperty[]
    listObject?: ListContainerProperty[]
  }): Promise<boolean> {
    const total = parts.textObject.length + (parts.listObject?.length ?? 0)
    try {
      if (!this.started) {
        const result = await this.run(() =>
          this.bridge.createStartUpPageContainer(
            new CreateStartUpPageContainer({ containerTotalNum: total, ...parts }),
          ),
        10_000)
        if (result !== 0) {
          console.error('createStartUpPageContainer 실패:', result)
          return false
        }
        this.started = true
        return true
      }
      return await this.run(() =>
        this.bridge.rebuildPageContainer(new RebuildPageContainer({ containerTotalNum: total, ...parts })),
      )
    } catch (err) {
      console.error('화면 렌더링 실패', err)
      return false
    }
  }
}

function headerText(content: string) {
  return new TextContainerProperty({
    xPosition: 0,
    yPosition: 0,
    width: W,
    height: HEADER_H,
    borderWidth: 0,
    borderColor: 5,
    paddingLength: 4,
    containerID: ID_HEADER,
    containerName: NAME_HEADER,
    content: truncate(content, 60),
    isEventCapture: 0,
  })
}

function footerText(content: string) {
  return new TextContainerProperty({
    xPosition: 0,
    yPosition: 288 - FOOTER_H,
    width: W,
    height: FOOTER_H,
    borderWidth: 0,
    borderColor: 5,
    paddingLength: 4,
    containerID: ID_FOOTER,
    containerName: NAME_FOOTER,
    content: truncate(content || ' ', 80),
    textColor: 2, // 안내 문구는 어둡게 (계층 표현)
    isEventCapture: 0,
  })
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`브리지 호출 시간 초과(${ms}ms)`)), ms)
    p.then(
      v => {
        clearTimeout(t)
        resolve(v)
      },
      e => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}
