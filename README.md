# 전화서비스 (Even Realities G2)

- 개발자: Charles Kim
- 저장소: https://github.com/javaos74/even-phone-service
- 패키지 ID: `com.charles.phoneservice`

G2 안경에서 한국어 음성으로 주소록 찾기, 전화걸기, 문자 보내기, 문자 검색을 하는 Even Hub 앱입니다.
휴대폰에서 실행되는 [G2 Bridge](../g2-bridge) 앱의 phone 모듈(`http://127.0.0.1:8765/v1/phone/…`)을 호출합니다.
(0.2.x까지는 Termux에서 돌리는 MCP 서버 `server.mjs`를 썼습니다. 0.3.0부터 G2 Bridge로 바꿨습니다.)

## 구조

| 파일 | 역할 |
|---|---|
| `src/main.ts` | 브리지 초기화, 설정 로드, 이벤트 연결 |
| `src/app.ts` | 메뉴와 각 기능의 화면 흐름, 입력 이벤트 처리 |
| `src/glasses.ts` | 576x288 화면 구성(머리말/목록·본문/안내), 브리지 호출 직렬화 |
| `src/stt.ts` | G2 마이크 PCM 수집, 무음 감지로 발화 종료, WAV 변환, OpenRouter로 한국어 전사 |
| `src/intent.ts` | "말로 하기": Azure OpenAI로 자연어 요청을 동작·받는 사람·본문으로 해석, 문자 본문 다듬기, 실패 시 규칙 기반 해석 |
| `src/korean.ts` | 인식 문장에서 이름·전화번호·검색어 추출("홍길동에게 전화해줘" → 홍길동, "공일공 일이삼사…" → 010…) |
| `src/phone.ts` | G2 Bridge phone 모듈 클라이언트(`findContact`, `searchSms`, `previewCall`→`dial`, `previewSms`→`sendSms`) |
| `src/ui.ts` | 휴대폰 화면(상태, 안경 화면 미러, 기록, 설정) |

## 사용 흐름 (안경)

- 첫 화면: 위/아래로 밀어 메뉴를 고르고 탭으로 선택, 두 번 탭하면 종료 확인. 처음과 끝이 이어집니다(0에서 위로 → 4, 4에서 아래로 → 0). 기능을 마치고 돌아오면 마지막에 고른 메뉴가 선택돼 있습니다.
  (리스트 컨테이너는 위/아래 이동을 펌웨어가 처리해 앱에 이벤트가 오지 않으므로, 첫 화면만 텍스트에 ▶ 표시를 직접 그립니다.)
- 음성 입력 화면: 말을 멈추면 자동 인식, 탭하면 바로 인식, 두 번 탭하면 취소.
- 하위 화면에서 두 번 탭하면 뒤로 갑니다.

0. **말로 하기**: 한 문장으로 요청 → LLM이 해석 → 해당 기능으로 바로 이어짐.
   - 예) "고운에게 오늘 집에서 저녁 먹어. 6시 30분쯤 도착 예정이라고 문자 보내줘"
     → 받는 사람 "고운" 연락처 검색(여러 개면 선택) → 다듬은 본문 미리보기 → 보내기 / 다시 말하기 / 취소.
   - 전화("엄마한테 전화해줘"), 연락처 찾기("김철수 번호 알려줘"), 문자 검색("택배 문자 찾아줘")도 처리합니다.
   - LLM은 해석과 본문 다듬기만 합니다. 발신·발송은 항상 안경에서 확인한 뒤에만 실행됩니다.
1. **주소록 찾기**: 이름을 말함 → 결과 목록 → 연락처 선택 → 번호별 "전화 걸기 / 문자 보내기".
2. **전화걸기**: 이름이나 번호를 말함 → (여러 개면 선택) → 확인 화면에서 탭하면 발신.
3. **문자 보내기**: 받는 사람을 말함 → 내용을 말함 → 미리보기 → 보내기 / 다시 말하기 / 취소.
4. **문자 검색**: 단어나 보낸 사람 이름을 말함 → 본문 검색 결과와 그 이름의 연락처 번호로 온 문자를 합쳐 최신순 목록(최근 10건, `문자 내용 · 보낸 사람`) → 선택하면 전문 → 탭하면 그 번호로 전화 걸기/문자 보내기.
   - 안경 리스트 항목은 UTF-8 63바이트(한글 약 21자)까지만 받습니다. 64바이트 이상이면 화면 전체가 거부되어 바이트 기준으로 자릅니다.

전화와 문자는 브릿지가 강제하는 2단계 규칙을 따릅니다. 먼저 preview로 번호(와 본문)를 확정하고 `confirmId`를 받은 뒤, 사용자가 안경에서 승인하면 그 `confirmId`로 발신·발송합니다. `confirmId`는 한 번만 쓸 수 있고 5분 뒤 만료되며, preview 때 확정된 번호·본문 외에는 보낼 수 없습니다.

## 음성인식(STT): OpenRouter

Even Hub SDK는 마이크 PCM(16kHz, s16le, mono)만 제공하고 텍스트 변환은 하지 않습니다.
그래서 녹음한 음성을 WAV로 바꿔 [OpenRouter Speech-to-Text API](https://openrouter.ai/docs/guides/overview/multimodal/stt)
(`POST https://openrouter.ai/api/v1/audio/transcriptions`)에 base64 JSON으로 보내고, `language=ko`로 한국어를 인식합니다.

- 기본 모델: `qwen/qwen-audio-3.1-asr-flash` (Alibaba 제공)
- 다른 모델 예: `openai/gpt-4o-mini-transcribe`, `openai/gpt-4o-transcribe`(더 정확), `openai/whisper-large-v3-turbo`(저렴), `elevenlabs/scribe-v2`, `deepgram/nova-3`
- 모델 목록: `curl https://openrouter.ai/api/v1/audio/transcriptions/models`
- API 키: https://openrouter.ai/settings/keys 에서 발급해 `.env.local`의 `VITE_STT_API_KEY` 또는 휴대폰 [설정]에 입력

## 자연어 해석: Azure OpenAI ("말로 하기")

[Responses API](https://learn.microsoft.com/azure/ai-foundry/openai/how-to/responses) (`POST /openai/v1/responses`)를 구조화 출력(`text.format: json_schema`)으로 호출합니다.
구조화 출력을 지원하지 않는 모델이면 `json_object` 모드로 다시 시도합니다. 개인 정보 보호를 위해 `store: false`로 보냅니다.

| 설정 | 값 |
|---|---|
| URL | v1 엔드포인트 `https://<리소스>.openai.azure.com/openai/v1` (뒤에 `/responses`를 붙여 호출). `…/responses`로 끝나는 전체 URL(`?api-version=…` 포함)도 그대로 사용할 수 있습니다 |
| 모델 | 배포 이름(필수). 빠른 소형 모델을 권장합니다(예: gpt-4.1-mini, gpt-5-mini) |
| API 키 | Azure 리소스의 키(`api-key` 헤더로 전송) |

URL과 배포 이름은 `.env.local`의 `VITE_NLU_URL`, `VITE_NLU_MODEL`로 빌드에 넣고(설정 화면에서는 바꿀 수 없음), API 키는 휴대폰 [설정]에서 입력합니다.
Vite는 `.env.example`을 읽지 않으므로 `cp .env.example .env.local` 후 값을 채우세요.
설정이 비어 있거나 호출이 실패하면 규칙 기반으로 해석합니다(이때는 본문을 다듬지 않고 "~라고" 같은 지시 표현만 떼어냅니다).
Azure 리소스 호스트는 `app.json`의 network whitelist에 추가해야 합니다.

## 실행

```bash
npm install
cp .env.example .env.local   # OpenRouter API 키 입력 (또는 앱 실행 후 휴대폰 화면 [설정]에서 입력)
npm run dev                  # http://<PC IP>:5173
npx evenhub qr --url http://<PC IP>:5173   # Even App에서 QR 스캔 → 실제 안경에서 실행
```

휴대폰에는 G2 Bridge 앱을 설치합니다 (`../g2-bridge/README.md`).

1. G2 Bridge에서 [시작] → 기능 목록의 **전화·문자**를 켜고 연락처·SMS·전화 권한을 허용
2. G2 Bridge 화면의 **토큰**을 이 앱의 휴대폰 [설정] → G2 Bridge 토큰에 입력하고 저장
3. 최근 기록에 "G2 Bridge v… 연결됨 · 전화 기능 준비 완료"가 나오면 준비 끝

앱은 휴대폰 WebView에서 동작하므로 `127.0.0.1:8765`는 휴대폰의 G2 Bridge를 가리킵니다.
PC 시뮬레이터(`npm run simulate`)에서는 PC의 127.0.0.1을 가리키므로 `adb forward tcp:8765 tcp:8765`로 휴대폰 브릿지를 연결해 쓸 수 있고, 마이크 입력은 실제 안경에서만 확인할 수 있습니다.

배포 패키지: `npm run pack` → `out.ehpk`

## 주의

- `app.json`의 `network` whitelist에는 `http://127.0.0.1:8765`, `https://openrouter.ai`와 Azure OpenAI 리소스 호스트가 있어야 합니다. 브릿지 주소(`VITE_BRIDGE_URL`)를 바꾸면 whitelist도 바꿔야 합니다.
- `.env.local`에 넣은 OpenRouter·Azure 키는 빌드 결과물에 포함됩니다. `.ehpk`를 다른 사람에게 배포할 때는 키를 비워 두고 휴대폰 [설정]에서 입력하세요(SDK 로컬 저장소에 저장됨).
