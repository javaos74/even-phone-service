// 전화서비스 for Even Realities G2 — Charles Kim (github.com/javaos74/even-phone-service)
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3000);
const MCP_TOKEN = process.env.MCP_TOKEN || "";

function normalizePhone(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^\d+]/g, "");
}

function digitsOnly(raw) {
  return String(raw || "").replace(/\D/g, "");
}

async function runTermuxCli(cmd, args, timeoutMs = 15000) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 15 * 1024 * 1024,
  });

  if (stderr && stderr.trim() && !stdout.trim()) {
    throw new Error(`${cmd} 오류: ${stderr.trim()}`);
  }

  return stdout.trim();
}

// 셸 문자열 보간 없이 위치 인자($1, $2...)로 파이프라인 실행
async function runPipeline(script, args, timeoutMs = 20000) {
  const { stdout, stderr } = await execFileAsync(
    "sh",
    ["-c", script, "_", ...args],
    {
      timeout: timeoutMs,
      maxBuffer: 15 * 1024 * 1024,
    }
  );

  if (stderr && stderr.trim() && !stdout.trim()) {
    throw new Error(`파이프라인 오류: ${stderr.trim()}`);
  }

  return stdout.trim();
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}


const JQ_FIND_CONTACT = `
jq -c --arg q "$1" --argjson lim "$2" '
  ($q | ascii_downcase) as $needle
  | [
      .[]
      | select(((.name // "") | tostring | ascii_downcase) | contains($needle))
      | {
          name: ((.name // "") | tostring | gsub("^[[:space:]]+|[[:space:]]+$"; "")),
          phones: [
            ((if (.numbers | type) == "array" then .numbers
              elif .number != null then [.number]
              else [] end)[]?)
            | if type == "string" then
                { label: "default", number: (. | gsub("[^0-9+]"; "")) }
              else
                {
                  label: ((.label // .type // "phone") | tostring),
                  number: (((.number // .value // "") | tostring) | gsub("[^0-9+]"; ""))
                }
              end
            | select((.number | length) >= 3)
          ]
        }
    ][: $lim]
'
`;

const JQ_FILTER_SMS = `
jq -c --arg box "$1" --arg q "$2" --arg digits "$3" --arg lim "$4" '
  (($lim | gsub("[^0-9]"; "") | if . == "" then 20 else tonumber end)) as $maxRows
  | ($q | ascii_downcase) as $needle
  | [
      .[]
      | (.body // "" | tostring) as $body
      | (.address // "" | tostring) as $addr
      | ($addr | gsub("[^0-9]"; "")) as $addrDigits
      | select(
          ($needle == "" or (($body | ascii_downcase) | contains($needle)) or (($addr | ascii_downcase) | contains($needle)))
          and
          ($digits == "" or (($addrDigits | length) > 0 and (($addrDigits | contains($digits)) or ($digits | contains($addrDigits)))))
        )
      | {
          number: $addr,
          received: (.received // .date // ""),
          body: $body,
          box: $box
        }
    ][: $maxRows]
'
`;


function createPhoneMcpServer() {
  const server = new McpServer({
    name: "termux-phone-sms-mcp",
    version: "1.0.0",
  });

  // 1. 이름으로 연락처 및 전화번호 조회 (jq 필터링)
  server.registerTool(
    "find_contact",
    {
      title: "Find Contact by Name",
      description:
        "Termux:API(termux-contact-list) 결과를 jq로 필터링해 이름으로 연락처와 전화번호 후보를 조회합니다.",
      inputSchema: {
        name: z.string().min(1).describe("검색할 이름 또는 키워드"),
        limit: z.number().int().min(1).max(50).default(10).describe("최대 반환 건수"),
      },
    },
    async ({ name, limit }) => {
      const raw = await runPipeline(
        `termux-contact-list | ${JQ_FIND_CONTACT}`,
        [name.trim(), String(limit)],
        20000
      );
      const matched = parseJsonSafe(raw, []);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                query: name,
                count: Array.isArray(matched) ? matched.length : 0,
                contacts: Array.isArray(matched) ? matched : [],
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 2. 문자 내역 조회
  server.registerTool(
    "list_sms",
    {
      title: "List SMS Messages",
      description: "Termux:API(termux-sms-list)를 사용해 SMS 문자 내역을 조회합니다.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20).describe("가져올 최대 문자 수"),
        type: z
          .enum(["inbox", "sent", "draft", "outbox"])
          .default("inbox")
          .describe("문자함 종류"),
        offset: z.number().int().min(0).default(0).describe("건너뛸 개수"),
      },
    },
    async ({ limit, type, offset }) => {
      const raw = await runTermuxCli(
        "termux-sms-list",
        ["-l", String(limit), "-t", type, "-o", String(offset)],
        15000
      );
      const messages = parseJsonSafe(raw, []);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                type,
                offset,
                count: Array.isArray(messages) ? messages.length : 0,
                messages,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 3. 문자 내역 검색 (jq 필터링)
  server.registerTool(
    "search_sms",
    {
      title: "Search SMS Messages",
      description:
        "termux-sms-list 출력에 jq 필터를 적용해 키워드 또는 전화번호로 일치하는 SMS를 검색합니다.",
      inputSchema: {
        query: z.string().optional().describe("문자 본문/발신자 검색 키워드"),
        phoneNumber: z.string().optional().describe("필터링할 전화번호"),
        type: z
          .enum(["inbox", "sent", "all"])
          .default("all")
          .describe("검색 대상 문자함"),
        limit: z.number().int().min(1).max(100).default(20).describe("최대 반환 건수"),
        scanLimit: z
          .number()
          .int()
          .min(20)
          .max(500)
          .default(200)
          .describe("검색을 위해 스캔할 최근 문자 수"),
      },
    },
    async ({ query, phoneNumber, type, limit, scanLimit }) => {
      const targets = type === "all" ? ["inbox", "sent"] : [type];
      const qTrim = (query || "").trim();
      const targetDigits = digitsOnly(phoneNumber);
      const filtered = [];

      for (const box of targets) {
        const remaining = limit - filtered.length;
        if (remaining <= 0) break;

        const safeLimit =
          Number.isFinite(Number(remaining)) && Number(remaining) > 0
            ? Math.floor(Number(remaining))
            : 20;
        const safeScanLimit =
          Number.isFinite(Number(scanLimit)) && Number(scanLimit) > 0
            ? Math.floor(Number(scanLimit))
            : 200;

        const raw = await runPipeline(
          `termux-sms-list -l "$5" -t "$1" | ${JQ_FILTER_SMS}`,
          [box, qTrim, targetDigits, String(safeLimit), String(safeScanLimit)],
          15000
        );

        const parsed = parseJsonSafe(raw, []);
        if (Array.isArray(parsed)) {
          filtered.push(...parsed);
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                query: query || null,
                phoneNumber: phoneNumber || null,
                count: filtered.length,
                messages: filtered.slice(0, limit),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 4. SMS 발송 (확인 플래그 적용)
  server.registerTool(
    "send_sms",
    {
      title: "Send SMS Message",
      description:
        "지정한 번호로 SMS를 발송합니다. 실수 발송 방지를 위해 confirm=true가 아니면 발송하지 않고 확인용 미리보기를 반환합니다.",
      inputSchema: {
        to: z.string().min(3).describe("수신 전화번호 (예: 01012345678 또는 +821012345678)"),
        message: z.string().min(1).max(1000).describe("전송할 문자 본문"),
        confirm: z
          .boolean()
          .default(false)
          .describe("실제 문자 발송 승인 여부 (true일 때만 실제 발송)"),
      },
    },
    async ({ to, message, confirm }) => {
      const cleanNumber = normalizePhone(to);
      if (!cleanNumber || digitsOnly(cleanNumber).length < 3) {
        throw new Error("유효한 수신 전화번호가 아닙니다.");
      }

      if (!confirm) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "confirmation_required",
                  action: "send_sms",
                  to: cleanNumber,
                  message,
                  instruction:
                    "사용자에게 수신 번호와 문자 본문을 확인받은 뒤 confirm=true로 다시 호출하세요.",
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const output = await runTermuxCli(
        "termux-sms-send",
        ["-n", cleanNumber, message],
        15000
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "sent",
                to: cleanNumber,
                detail: output || "SMS 발송 명령 실행 완료",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 5. 전화 발신 (확인 플래그 적용)
  server.registerTool(
    "make_call",
    {
      title: "Make Phone Call",
      description:
        "지정한 전화번호로 전화를 겁니다. 실수 발신 방지를 위해 confirm=true가 아니면 발신하지 않고 확인용 미리보기를 반환합니다.",
      inputSchema: {
        phoneNumber: z
          .string()
          .min(3)
          .describe("발신할 전화번호 (예: 01012345678)"),
        confirm: z
          .boolean()
          .default(false)
          .describe("실제 전화 발신 승인 여부 (true일 때만 실제 발신)"),
      },
    },
    async ({ phoneNumber, confirm }) => {
      const cleanNumber = normalizePhone(phoneNumber);
      if (!cleanNumber || digitsOnly(cleanNumber).length < 3) {
        throw new Error("유효한 발신 전화번호가 아닙니다.");
      }

      if (!confirm) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "confirmation_required",
                  action: "make_call",
                  phoneNumber: cleanNumber,
                  instruction:
                    "사용자에게 발신 번호를 확인받은 뒤 confirm=true로 다시 호출하세요.",
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const output = await runTermuxCli(
        "termux-telephony-call",
        [cleanNumber],
        15000
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "dialed",
                phoneNumber: cleanNumber,
                detail: output || "전화 발신 명령 실행 완료",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

const app = express();
app.use(express.json());

// Even App WebView(G2 앱)에서 호출할 수 있도록 CORS 허용.
// WebView 는 CORS 를 그대로 적용하므로 preflight(OPTIONS) 응답과
// mcp-session-id 헤더 노출이 필요하다. 인증 미들웨어보다 먼저 와야 한다.
app.use("/mcp", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
  if (req.method === "OPTIONS") {
    // Chromium Private Network Access: 다른 출처에서 localhost 로의 요청 허용
    if (req.headers["access-control-request-private-network"]) {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    res.sendStatus(204);
    return;
  }
  next();
});

app.use("/mcp", (req, res, next) => {
  if (!MCP_TOKEN) return next();
  const auth = req.headers.authorization || "";
  if (auth !== `Bearer ${MCP_TOKEN}`) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
});

const transports = new Map();

app.all("/mcp", async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    let transport = sessionId ? transports.get(sessionId) : undefined;

    if (!transport && req.method === "POST") {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          transports.set(sid, transport);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          transports.delete(transport.sessionId);
        }
      };

      const server = createPhoneMcpServer();
      await server.connect(transport);
    }

    if (!transport) {
      res.status(400).json({ error: "Invalid or missing MCP session" });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Internal MCP server error",
      });
    }
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Termux Phone/SMS MCP server listening on http://0.0.0.0:${PORT}/mcp`);
});
