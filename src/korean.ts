// 한국어 음성인식 결과를 이름/번호/검색어로 정리하는 유틸리티.

const DIGIT_WORDS: Record<string, string> = {
  공: '0', 영: '0', 일: '1', 이: '2', 삼: '3', 사: '4',
  오: '5', 육: '6', 륙: '6', 칠: '7', 팔: '8', 구: '9',
}

const PUNCT = /[.,!?~"'“”‘’…·:;()[\]]/g

/** STT 결과의 문장부호와 앞뒤 공백 제거 */
export function cleanUtterance(text: string): string {
  return text.replace(PUNCT, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * 발화가 전화번호이면 숫자 문자열을 반환한다.
 * "010-1234-5678", "공일공 일이삼사 오육칠팔", "010 1234 5678번" 등을 처리한다.
 */
export function extractPhoneNumber(text: string): string | null {
  let s = cleanUtterance(text)
    .replace(/(번호|번|으로|로|에게|한테|께)\s*(전화|문자).*$/, '')
    .replace(/\s*(번으로|번호로|번|으로)$/, '')
    .replace(/[\s-]/g, '')
  if (s.startsWith('+')) s = s.slice(1)

  if (/^\d{3,15}$/.test(s)) return s

  // 한글 숫자 읽기("공일공...")는 이름과 혼동되지 않도록 7자리 이상만 인정
  if (/^[공영일이삼사오육륙칠팔구\d]+$/.test(s)) {
    const digits = [...s].map(ch => DIGIT_WORDS[ch] ?? ch).join('')
    if (digits.length >= 7 && digits.length <= 15) return digits
  }
  return null
}

const NAME_SUFFIXES = [
  /(에게|한테|께|에다가|한테다가)?\s*(전화|문자|메시지|연락)\s*.*$/,
  /\s*(연락처|전화번호|번호)\s*(좀)?\s*(찾아|검색|알려|보여)?.*$/,
  /\s*(을|를)?\s*(찾아|검색|알려|보여)\s*(줘|주세요|줄래|봐|해줘|해 줘)?.*$/,
  /\s*(에게서|한테서|으로부터|로부터|에서)\s*(온|받은)?\s*(문자|메시지)?.*$/,
  /\s*(이|가)?\s*(보낸|준)\s*(문자|메시지)?.*$/,
  /(에게|한테|께)$/,
  /\s*(님|씨)$/,
]

/** "홍길동에게 전화해줘" → "홍길동", "김철수 연락처 찾아줘" → "김철수" */
export function extractName(text: string): string {
  let s = cleanUtterance(text)
  for (let i = 0; i < 3; i++) {
    const before = s
    for (const re of NAME_SUFFIXES) s = s.replace(re, '').trim()
    if (s === before) break
  }
  return s || cleanUtterance(text)
}

const SEARCH_SUFFIXES = [
  /\s*(관련|관련된|들어간|포함된|포함한|있는)?\s*(문자|메시지|SMS)\s*(을|를)?\s*(검색|찾아|보여|알려)?.*$/i,
  /\s*(을|를)?\s*(검색|찾아|보여|알려)\s*(줘|주세요|줄래|봐|해줘)?.*$/,
  /\s*(에게서|한테서|으로부터|로부터|에서|이|가)?\s*(온|보낸|받은)$/,
  /\s*(이라는|라는|이란|란)\s*(단어|말|내용)?\s*(이|가)?$/,
]

/** "택배 관련 문자 찾아줘" → "택배", "홍길동한테서 온 문자" → "홍길동" */
export function extractSearchQuery(text: string): string {
  let s = cleanUtterance(text)
  for (let i = 0; i < 3; i++) {
    const before = s
    for (const re of SEARCH_SUFFIXES) s = s.replace(re, '').trim()
    if (s === before) break
  }
  return s || cleanUtterance(text)
}

/** 메시지 본문: 문장부호는 유지하고 공백만 정리 */
export function cleanMessageBody(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 표시용 번호: 01012345678 → 010-1234-5678 */
export function formatPhone(number: string): string {
  const d = number.replace(/[^\d+]/g, '')
  const local = d.startsWith('+82') ? '0' + d.slice(3) : d
  if (/^01\d{8,9}$/.test(local)) {
    return local.length === 10
      ? `${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`
      : `${local.slice(0, 3)}-${local.slice(3, 7)}-${local.slice(7)}`
  }
  if (/^02\d{7,8}$/.test(local)) {
    return local.length === 9
      ? `02-${local.slice(2, 5)}-${local.slice(5)}`
      : `02-${local.slice(2, 6)}-${local.slice(6)}`
  }
  if (/^0\d{2}\d{7,8}$/.test(local)) {
    return local.length === 10
      ? `${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`
      : `${local.slice(0, 3)}-${local.slice(3, 7)}-${local.slice(7)}`
  }
  return number
}

/** 번호 비교용 정규화(국가번호 +82 → 0) */
export function phoneKey(number: string): string {
  const d = number.replace(/\D/g, '')
  return d.startsWith('82') && d.length >= 11 ? '0' + d.slice(2) : d
}

const LABELS: Record<string, string> = {
  mobile: '휴대폰', home: '집', work: '직장', main: '대표', other: '기타',
  default: '', phone: '', fax_work: '팩스', fax_home: '팩스',
}

export function phoneLabel(label: string): string {
  const key = label.toLowerCase()
  return key in LABELS ? LABELS[key] : label
}
