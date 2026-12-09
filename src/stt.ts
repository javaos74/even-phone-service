// 음성 입력: G2 마이크 PCM 수집 → 무음 감지(VAD)로 발화 종료 판단 → OpenRouter STT 로 전사.
// G2 마이크 포맷: PCM s16le, 16 kHz, mono (event.audioEvent.audioPcm)

const SAMPLE_RATE = 16_000
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000

export interface RecorderOptions {
  /** 발화 후 이 시간(ms) 동안 조용하면 자동 종료 */
  silenceMs?: number
  /** 이 시간(ms) 안에 말을 시작하지 않으면 종료 */
  noSpeechTimeoutMs?: number
  /** 최대 녹음 시간(ms) */
  maxMs?: number
  /** 녹음 상태 표시용 콜백(약 250ms 간격) */
  onProgress?: (p: { elapsedMs: number; speaking: boolean; level: number }) => void
}

export type StopReason = 'silence' | 'manual' | 'max' | 'no-speech' | 'cancel'

export interface Recording {
  pcm: Uint8Array
  reason: StopReason
  hadSpeech: boolean
}

/** PCM 프레임을 모으며 무음 기반 자동 종료를 판단한다. */
export class VoiceRecorder {
  private chunks: Uint8Array[] = []
  private bytes = 0
  private noiseFloor = 0
  private calibratedMs = 0
  private speechMs = 0
  private silenceRunMs = 0
  private hadSpeech = false
  private lastProgress = 0
  private level = 0
  private done = false
  private resolve!: (r: Recording) => void
  readonly result: Promise<Recording>

  private readonly silenceMs: number
  private readonly noSpeechTimeoutMs: number
  private readonly maxMs: number

  constructor(private opts: RecorderOptions = {}) {
    this.silenceMs = opts.silenceMs ?? 1300
    this.noSpeechTimeoutMs = opts.noSpeechTimeoutMs ?? 7000
    this.maxMs = opts.maxMs ?? 15_000
    this.result = new Promise(r => (this.resolve = r))
  }

  get active() {
    return !this.done
  }

  push(chunk: Uint8Array) {
    if (this.done || chunk.byteLength < 2) return
    // 이벤트 버퍼가 재사용될 수 있으므로 복사
    const copy = chunk.slice()
    this.chunks.push(copy)
    this.bytes += copy.byteLength

    const chunkMs = copy.byteLength / BYTES_PER_MS
    const rms = computeRms(copy)
    this.level = rms

    // 첫 300ms 로 주변 소음 수준 추정
    if (this.calibratedMs < 300) {
      this.noiseFloor = this.calibratedMs === 0 ? rms : (this.noiseFloor * 0.8 + rms * 0.2)
      this.calibratedMs += chunkMs
    } else if (!this.hadSpeech) {
      this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05
    }

    const threshold = Math.max(600, this.noiseFloor * 2.5)
    const speaking = rms > threshold

    if (speaking) {
      this.speechMs += chunkMs
      this.silenceRunMs = 0
      if (this.speechMs >= 150) this.hadSpeech = true
    } else {
      this.silenceRunMs += chunkMs
    }

    const elapsed = this.elapsedMs
    if (elapsed - this.lastProgress >= 250) {
      this.lastProgress = elapsed
      this.opts.onProgress?.({ elapsedMs: elapsed, speaking, level: this.level })
    }

    if (this.hadSpeech && this.silenceRunMs >= this.silenceMs) this.finish('silence')
    else if (!this.hadSpeech && elapsed >= this.noSpeechTimeoutMs) this.finish('no-speech')
    else if (elapsed >= this.maxMs) this.finish('max')
  }

  get elapsedMs() {
    return this.bytes / BYTES_PER_MS
  }

  stop(reason: StopReason = 'manual') {
    this.finish(reason)
  }

  private finish(reason: StopReason) {
    if (this.done) return
    this.done = true
    const pcm = new Uint8Array(this.bytes)
    let off = 0
    for (const c of this.chunks) {
      pcm.set(c, off)
      off += c.byteLength
    }
    this.chunks = []
    // 수동 종료 시에는 VAD 판단과 관계없이 0.5초 이상이면 말한 것으로 본다
    const hadSpeech = this.hadSpeech || (reason === 'manual' && this.elapsedMs > 500)
    this.resolve({ pcm, reason, hadSpeech })
  }
}

function computeRms(chunk: Uint8Array): number {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  const n = Math.floor(chunk.byteLength / 2)
  let sum = 0
  for (let i = 0; i < n; i++) {
    const s = view.getInt16(i * 2, true)
    sum += s * s
  }
  return n ? Math.sqrt(sum / n) : 0
}

/** PCM s16le mono 16kHz → WAV 바이트 */
export function pcmToWav(pcm: Uint8Array): Uint8Array {
  const wav = new Uint8Array(44 + pcm.byteLength)
  const v = new DataView(wav.buffer)
  const writeStr = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  writeStr(0, 'RIFF')
  v.setUint32(4, 36 + pcm.byteLength, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  v.setUint32(16, 16, true) // fmt chunk size
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // mono
  v.setUint32(24, SAMPLE_RATE, true)
  v.setUint32(28, SAMPLE_RATE * 2, true) // byte rate
  v.setUint16(32, 2, true) // block align
  v.setUint16(34, 16, true) // bits per sample
  writeStr(36, 'data')
  v.setUint32(40, pcm.byteLength, true)
  wav.set(pcm, 44)
  return wav
}

/** Uint8Array → base64 (큰 배열도 스택 초과 없이 처리) */
export function toBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

export interface SttSettings {
  url: string
  model: string
  apiKey: string
}

/**
 * OpenRouter Speech-to-Text API(POST /api/v1/audio/transcriptions)로 한국어 전사.
 * 요청: { model, input_audio: { data: base64, format: 'wav' }, language, prompt }
 * 응답: { text, usage }
 * https://openrouter.ai/docs/guides/overview/multimodal/stt
 */
export async function transcribeKorean(
  pcm: Uint8Array,
  settings: SttSettings,
  hint?: string,
  timeoutMs = 20_000,
): Promise<string> {
  if (!settings.apiKey) throw new Error('OpenRouter API 키가 설정되지 않았습니다')

  const body: Record<string, unknown> = {
    model: settings.model,
    input_audio: { data: toBase64(pcmToWav(pcm)), format: 'wav' },
    language: 'ko',
    temperature: 0,
  }
  // 문맥 힌트(OpenAI·Groq 계열 모델에서만 사용, 나머지는 무시됨)
  if (hint) body.prompt = hint

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(settings.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let msg = text
      try {
        msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text
      } catch {
        /* JSON 아님 */
      }
      throw new Error(`STT 오류 ${res.status}: ${msg.slice(0, 120)}`)
    }
    const data = (await res.json()) as { text?: string }
    return (data.text ?? '').trim()
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw new Error('STT 응답 시간 초과')
    throw err
  } finally {
    clearTimeout(timer)
  }
}
