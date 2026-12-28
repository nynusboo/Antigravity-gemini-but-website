import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { execFile, execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GeminiBrowser } from "./gemini_browser.mjs";
import {
  REMOTE_MCP_TOOLS,
  executeRemoteTool,
  readRuntimeEnv,
  persistRuntimeEnvIfPresent,
  readAntigravityTranscript,
  readAntigravityTimeline,
  createEmptyConversation,
  discoverInstalledSkills,
  beginTurnCheckpoint,
  getTurnDiff,
  revertCheckpoint,
  revertSingleHunk,
  keepCheckpoint,
  listCheckpoints,
  buildAutoRulesSummary,
  loadPolicy,
  savePolicy,
  resolveInteractivePrompt,
  cancelAllInteractivePrompts,
  listPendingPrompts,
  killAllActiveSubprocesses,
  getTerminalBuffer,
  runLifecycleHooks,
  initSchedules,
  updateLiveIdeContext,
  getLiveIdeContext,
  getDiagnosticsCache,
} from "./agy_tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "..");
const BRAIN_ROOT = path.join(os.homedir(), ".gemini", "antigravity", "brain");
const STATE_PATH = path.join(PLUGIN_DIR, "state.json");
const CHAT_HISTORY_PATH = path.join(PLUGIN_DIR, "chat_history.json");
const UPLOADS_TMP_DIR = path.join(PLUGIN_DIR, "uploads_tmp");
const WORKSPACE_DIR =
  process.env.AGY_WORKSPACE_DIR ||
  (process.cwd() !== path.parse(process.cwd()).root ? process.cwd() : os.homedir());
const HTTP_LOG_PATH = path.join(PLUGIN_DIR, "http.log");
const CHROME_PROFILE_DIR = path.join(PLUGIN_DIR, "chrome-profile");
const APP_URI = "ui://tailscale-bridge/app.html";
const DEFAULT_PORT = 8788;
const DEFAULT_MOUNT_PATH = "/agy";
const geminiBrowser = new GeminiBrowser(CHROME_PROFILE_DIR, 9333);

persistRuntimeEnvIfPresent(PLUGIN_DIR);

function getWorkspaceDir() {
  try {
    const ws = readRuntimeEnv(PLUGIN_DIR).workspaceDir;
    if (ws && typeof ws === "string" && ws.trim()) return ws.trim();
  } catch {
    // fallback
  }
  return WORKSPACE_DIR;
}

function isAllowedLocalOrigin(origin) {
  const o = String(origin || "").trim();
  if (!o) return true;
  return /^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?|vscode-file:\/\/.+|file:\/\/.*)$/i.test(o);
}

function logHttp(method, rawUrl, status, extra = "") {
  try {
    if (fs.existsSync(HTTP_LOG_PATH)) {
      const st = fs.statSync(HTTP_LOG_PATH);
      if (st.size > 1_048_576) {
        const buf = fs.readFileSync(HTTP_LOG_PATH);
        fs.writeFileSync(HTTP_LOG_PATH, buf.subarray(Math.max(0, buf.length - 262_144)));
      }
    }
    const safeUrl = state?.token ? String(rawUrl || "").replaceAll(state.token, "<token>") : String(rawUrl || "");
    const line = `[${new Date().toISOString()}] ${method} ${safeUrl} -> ${status}${extra ? " " + extra : ""}\n`;
    fs.appendFileSync(HTTP_LOG_PATH, line, "utf8");
  } catch {
    // ignore
  }
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const validModel = ["carbon", "neon", "helium", "carbon_task", "neon_task", "helium_task"].includes(parsed.geminiModel);
    const validEffort = ["low", "medium", "high", "task"].includes(parsed.geminiEffort);
    const next = {
      port: Number.isInteger(parsed.port) ? parsed.port : DEFAULT_PORT,
      mountPath: normalizeMountPath(parsed.mountPath || DEFAULT_MOUNT_PATH),
      token: typeof parsed.token === "string" && parsed.token.length >= 8 ? parsed.token : crypto.randomBytes(18).toString("base64url"),
      mcpAlias: typeof parsed.mcpAlias === "string" && parsed.mcpAlias.trim() ? parsed.mcpAlias.trim().replace(/^@+/, "") : "antigravity",
      geminiModel: validModel ? parsed.geminiModel : "carbon_task",
      geminiEffort: validEffort ? parsed.geminiEffort : "task",
      forwardToConversation: parsed.forwardToConversation !== false,
      autoStartBridge: Boolean(parsed.autoStartBridge),
      messages: Array.isArray(parsed.messages) ? parsed.messages.slice(-100) : [],
    };
    if (!validModel || !validEffort) saveState(next);
    return next;
  } catch {
    const fresh = {
      port: DEFAULT_PORT,
      mountPath: DEFAULT_MOUNT_PATH,
      token: crypto.randomBytes(18).toString("base64url"),
      mcpAlias: "antigravity",
      geminiModel: "carbon_task",
      geminiEffort: "task",
      forwardToConversation: true,
      autoStartBridge: false,
      messages: [],
    };
    saveState(fresh);
    return fresh;
  }
}

const BUS_EPOCH = crypto.randomBytes(6).toString("hex");
const busEvents = [];
let busSeq = 0;
let currentActiveTurnId = "";

function emitBusEvent(kind, payload = {}) {
  const ev = {
    id: ++busSeq,
    epoch: BUS_EPOCH,
    turnId: String(payload.turnId || currentActiveTurnId || ""),
    kind,
    timestamp: Date.now(),
    ...payload,
  };
  busEvents.push(ev);
  if (busEvents.length > 200) busEvents.shift();
  return ev;
}

function buildMcpInitializeInstructions() {
  const wsDir = getWorkspaceDir();
  const rawRules = buildAutoRulesSummary(wsDir) || "";
  const trimmedRules = rawRules.length > 700 ? rawRules.slice(0, 700) + "\n...(gọi read_rules khi cần)" : rawRules;
  return [
    `Antigravity Local MCP Server (workspace: ${wsDir}).`,
    "",
    "QUY TẮC TIẾT KIỆM TOOL CALL (BẮT BUỘC):",
    "1. Luôn gom nhiều thao tác (`read_file`, `search_text`, `edit_file`, `multi_edit_file`, `run_command`, `send_message`, ...) vào MỘT lượt `batch_tools` (hoặc nối lệnh shell bằng `&&` trong 1 `run_command`) để giảm tối đa số lượt gọi MCP trên Gemini Web.",
    "2. BỎ QUA các lượt gọi trang trí `update_plan` / `update_status` với tác vụ ngắn và vừa; chỉ gọi `update_plan` khi tác vụ rất lớn gồm nhiều giai đoạn.",
    "3. Đặt `send_message` ở bước cuối bên trong `batch_tools` (hoặc gọi 1 lần cuối duy nhất). Nếu sắp chạm trần quota tool-call, hãy trả lời thẳng bằng text trên web (Antigravity vẫn đọc được từ DOM).",
    "4. Chỉ gọi tool đọc ngữ cảnh (`agy_read_current_chat`, `get_ide_context`, `read_rules`, `list_skills`/`read_skill`) khi yêu cầu người dùng thực sự cần.",
    trimmedRules ? `\nTÓM TẮT LUẬT WORKSPACE:\n${trimmedRules}` : "",
  ]
    .filter((s) => s !== null && s !== undefined)
    .join("\n")
    .trim();
}

function formatMcpPrompt(rawText, alias, mentionContextBlock = "", opts = {}) {
  const text = String(rawText || "").trim();
  if (!text) return "";
  const cleanAlias = String(alias || "antigravity").trim().replace(/^@+/, "") || "antigravity";
  const isTaskModel = Boolean(opts && opts.isTaskModel);
  const hasExplicitMention = text.startsWith("@") || new RegExp(`@${cleanAlias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
  const mentionPrefix = mentionContextBlock ? `${mentionContextBlock}\n\n` : "";
  if (hasExplicitMention) return `${mentionPrefix}${text}`;
  if (isTaskModel) {
    return `@${cleanAlias} [Task Mode — ưu tiên gom lệnh bằng batch_tools/run_command &&, tránh gọi thừa update_plan/update_status, kết thúc gửi kết quả qua send_message]:\n${mentionPrefix}${text}`;
  }
  return `@${cleanAlias} (ưu tiên batch_tools để tiết kiệm lượt tool, trả lời qua send_message):\n${mentionPrefix}${text}`;
}

function saveState(s) {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {
    // ignore state persist errors
  }
}

function loadChatHistory() {
  try {
    const raw = fs.readFileSync(CHAT_HISTORY_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let chatHistoryWriteChain = Promise.resolve();
function saveChatHistory(turnsByConv) {
  try {
    if (!turnsByConv || typeof turnsByConv !== "object") return;
    const entries = Object.entries(turnsByConv)
      .filter(([, v]) => Array.isArray(v) && v.length)
      .slice(-50);
    const slim = {};
    for (const [k, v] of entries) {
      slim[k] = v.slice(-60);
    }
    const payloadStr = JSON.stringify(slim);
    const tmp = `${CHAT_HISTORY_PATH}.tmp`;
    chatHistoryWriteChain = chatHistoryWriteChain
      .then(async () => {
        await fs.promises.writeFile(tmp, payloadStr, "utf8");
        await fs.promises.rename(tmp, CHAT_HISTORY_PATH);
      })
      .catch(() => {});
  } catch {
    // ignore
  }
}

const WS_IGNORE_DIRS = new Set([
  ".git", "node_modules", "target", ".venv", "venv", "__pycache__",
  "dist", ".next", ".backups", "chrome-profile", "journal_archive", "journal_blobs",
]);

function cleanupOldUploads() {
  try {
    if (!fs.existsSync(UPLOADS_TMP_DIR)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(UPLOADS_TMP_DIR)) {
      const p = path.join(UPLOADS_TMP_DIR, name);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > 2 * 60 * 60 * 1000) {
          fs.rmSync(p, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function saveIncomingAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || !rawAttachments.length) return [];
  cleanupOldUploads();
  try { fs.mkdirSync(UPLOADS_TMP_DIR, { recursive: true }); } catch { /* ignore */ }
  const saved = [];
  const items = rawAttachments.slice(0, 10);
  const batchDir = path.join(UPLOADS_TMP_DIR, `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`);
  try { fs.mkdirSync(batchDir, { recursive: true }); } catch { /* ignore */ }
  const usedNames = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rawName = String(item.name || "attachment.bin").replace(/[\\/:*?"<>|\r\n]+/g, "_").slice(0, 120) || "attachment.bin";
    let b64 = String(item.dataBase64 || "").trim();
    if (!b64) continue;
    const commaIdx = b64.indexOf(",");
    if (b64.startsWith("data:") && commaIdx >= 0) {
      b64 = b64.slice(commaIdx + 1);
    }
    const buf = Buffer.from(b64, "base64");
    if (!buf.length || buf.length > 15 * 1024 * 1024) continue;
    let finalName = rawName;
    if (usedNames.has(finalName.toLowerCase())) {
      const ext = path.extname(rawName);
      const base = rawName.slice(0, rawName.length - ext.length);
      let n = 2;
      while (usedNames.has(`${base}_${n}${ext}`.toLowerCase())) n += 1;
      finalName = `${base}_${n}${ext}`;
    }
    usedNames.add(finalName.toLowerCase());
    const dest = path.join(batchDir, finalName);
    fs.writeFileSync(dest, buf);
    saved.push({ path: dest, name: finalName, size: buf.length, mimeType: String(item.mimeType || "") });
  }
  return saved;
}

function listWorkspaceFiles(query = "", limit = 30) {
  const q = String(query || "").trim().toLowerCase();
  const root = WORKSPACE_DIR;
  if (!fs.existsSync(root)) return [];
  const results = [];
  const stack = [""];
  let visited = 0;
  while (stack.length && visited < 2500) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, relDir) : root;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      visited += 1;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (!WS_IGNORE_DIRS.has(name) && !name.startsWith(".")) {
          stack.push(relDir ? `${relDir}/${name}` : name);
        }
      } else if (ent.isFile()) {
        const rel = relDir ? `${relDir}/${name}` : name;
        if (!q || rel.toLowerCase().includes(q)) {
          results.push({ path: rel, name });
        }
      }
    }
  }
  results.sort((a, b) => {
    const aStarts = q && a.name.toLowerCase().startsWith(q) ? 0 : 1;
    const bStarts = q && b.name.toLowerCase().startsWith(q) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.path.length - b.path.length || a.path.localeCompare(b.path);
  });
  return results.slice(0, Math.max(1, Math.min(60, Number(limit) || 30)));
}

function resolveWorkspaceFile(candidate) {
  const raw = String(candidate || "").trim().replace(/^@+/, "").replace(/^["'`]+|["'`]+$/g, "");
  if (!raw || raw.length > 260) return null;
  const root = path.resolve(WORKSPACE_DIR);
  const direct = path.resolve(root, raw);
  if (direct.startsWith(root + path.sep) || direct === root) {
    try {
      if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
        return { abs: direct, rel: path.relative(root, direct).replace(/\\/g, "/") };
      }
    } catch { /* ignore */ }
  }
  // Fallback: match by basename if unambiguous or first match
  const matches = listWorkspaceFiles(raw, 5);
  const exactName = matches.find((m) => m.name.toLowerCase() === raw.toLowerCase() || m.path.toLowerCase() === raw.toLowerCase());
  if (exactName) {
    const abs = path.resolve(root, exactName.path);
    return { abs, rel: exactName.path };
  }
  return null;
}

function buildMentionContextBlock(message, explicitMentions, extra = {}) {
  const candidates = [];
  if (Array.isArray(explicitMentions)) {
    for (const m of explicitMentions) {
      if (typeof m === "string") candidates.push(m);
      else if (m && typeof m === "object") candidates.push(m.path || m.label || "");
    }
  }
  const text = String(message || "");
  const re = /(?:^|[\s([{"'])@([A-Za-z0-9_./:\\-]{2,200})/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const token = match[1].replace(/[.,;:!?)\]}"']+$/, "");
    if (token && !/^(antigravity|gemini)$/i.test(token)) {
      candidates.push(token);
    }
  }
  const specialBlocks = [];
  const fileCandidates = [];
  const seenSpecial = new Set();
  for (const rawC of candidates) {
    const c = String(rawC || "").trim().replace(/^@+/, "");
    const low = c.toLowerCase();
    if (!c || seenSpecial.has(low)) continue;
    if (low === "terminal") {
      seenSpecial.add(low);
      const tb = getTerminalBuffer(60);
      const domTerm = String(extra?.ideContext?.terminalText || getLiveIdeContext().terminalText || "").trim();
      const body = tb.lines.length ? tb.lines.join("\n").slice(0, 3500) : (domTerm ? domTerm.slice(0, 3500) : "(chưa có log terminal)");
      specialBlocks.push(`--- @terminal (cwd: ${tb.cwd || WORKSPACE_DIR}) ---\n${body}`);
    } else if (low === "problems") {
      seenSpecial.add(low);
      const probs = Array.isArray(extra?.ideContext?.problems) ? extra.ideContext.problems : [];
      const diag = getDiagnosticsCache();
      const parts = [];
      if (probs.length) parts.push("[IDE Panel]\n" + probs.join("\n"));
      if (diag && diag.updatedAt && (diag.items?.length || !diag.ok)) {
        const dStr = diag.items?.length
          ? diag.items.slice(0, 15).map((d) => `${d.file ? d.file + ":" + d.line + " " : ""}[${d.severity}] ${d.message}`).join("\n")
          : diag.rawOutput.slice(0, 2000);
        parts.push(`[Diagnostics ${diag.kind || "auto"}]\n${dStr}`);
      }
      specialBlocks.push(`--- @problems ---\n${parts.length ? parts.join("\n\n") : "(không thấy lỗi hiện tại — có thể gọi get_diagnostics để kiểm tra)"}`);
    } else if (low === "git") {
      seenSpecial.add(low);
      try {
        const st = execFileSync("git", ["status", "--short"], { cwd: WORKSPACE_DIR, timeout: 4000, windowsHide: true }).toString("utf8").trim();
        const df = execFileSync("git", ["diff", "--stat"], { cwd: WORKSPACE_DIR, timeout: 4000, windowsHide: true }).toString("utf8").trim();
        specialBlocks.push(`--- @git (${WORKSPACE_DIR}) ---\n${st || "(working tree clean)"}${df ? "\n\n" + df : ""}`);
      } catch {
        specialBlocks.push("--- @git ---\n(không đọc được trạng thái git)");
      }
    } else if (low === "rules") {
      seenSpecial.add(low);
      const rSum = buildAutoRulesSummary(WORKSPACE_DIR);
      specialBlocks.push(`--- @rules ---\n${rSum || "(không có file luật AGENTS.md / GEMINI.md)"}`);
    } else if (low === "mcp") {
      seenSpecial.add(low);
      const names = REMOTE_MCP_TOOLS.map((t) => t.name).join(", ");
      const pol = loadPolicy(PLUGIN_DIR, WORKSPACE_DIR);
      specialBlocks.push(`--- @mcp (antigravity-mcp · ${REMOTE_MCP_TOOLS.length} tools · policy=${pol.mode}) ---\n${names}`);
    } else if (low === "conv" || low === "conversation" || low.startsWith("conv:")) {
      seenSpecial.add(low);
      let targetCid = extra?.convId || "";
      if (low.startsWith("conv:")) {
        const qId = c.slice(5).trim().toLowerCase();
        if (qId && fs.existsSync(BRAIN_ROOT)) {
          try {
            const dirs = fs.readdirSync(BRAIN_ROOT, { withFileTypes: true })
              .filter((d) => d.isDirectory() && /^[a-f0-9-]{8,64}$/i.test(d.name));
            const found = dirs.find((d) => d.name.toLowerCase().startsWith(qId));
            if (found) targetCid = found.name;
          } catch {}
        }
      }
      if (targetCid) {
        const tr = readAntigravityTranscript(targetCid, { lastN: 12, maxCharsPerMsg: 600 });
        if (tr.ok && tr.turns.length) {
          specialBlocks.push(`--- @conv:${targetCid.slice(0, 8)} ---\n${tr.turns.map((t) => `[${t.role}]: ${t.text}`).join("\n").slice(0, 3500)}`);
        }
      }
    } else if (low.startsWith("skill:")) {
      seenSpecial.add(low);
      const skName = c.slice(6).trim().toLowerCase();
      const sk = discoverInstalledSkills(PLUGIN_DIR).find((s) => s.name.toLowerCase() === skName || s.name.toLowerCase().includes(skName));
      if (sk && fs.existsSync(sk.path)) {
        try {
          const content = fs.readFileSync(sk.path, "utf8").slice(0, 6000);
          specialBlocks.push(`--- @skill:${sk.name} (${sk.path}) ---\n${content}`);
        } catch {}
      }
    } else {
      fileCandidates.push(c);
    }
  }
  const seen = new Set();
  const blocks = [...specialBlocks];
  for (const cand of fileCandidates) {
    if (blocks.length >= 8) break;
    const resolved = resolveWorkspaceFile(cand);
    if (!resolved || seen.has(resolved.rel)) continue;
    seen.add(resolved.rel);
    try {
      const st = fs.statSync(resolved.abs);
      if (st.size <= 6000) {
        const content = fs.readFileSync(resolved.abs, "utf8");
        if (!content.includes("\u0000")) {
          blocks.push(`--- @${resolved.rel} (${st.size} bytes) ---\n${content}`);
          continue;
        }
      }
      blocks.push(`--- @${resolved.rel} (${st.size} bytes, dùng read_file("${resolved.rel}") để xem đầy đủ) ---`);
    } catch {
      // ignore
    }
  }
  if (!blocks.length) return "";
  return `[Ngữ cảnh @mention từ Antigravity]\n${blocks.join("\n\n")}\n[Hết ngữ cảnh @mention]`;
}

function listRecentBrainConvs(limit = 4) {
  if (!fs.existsSync(BRAIN_ROOT)) return [];
  try {
    return fs.readdirSync(BRAIN_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[a-f0-9-]{8,64}$/i.test(d.name))
      .map((d) => {
        const full = path.join(BRAIN_ROOT, d.name);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch {}
        return { id: d.name, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);
  } catch {
    return [];
  }
}

function listRichMentions(query = "", limit = 14) {
  const q = String(query || "").trim().toLowerCase();
  const specials = [
    { path: "terminal", name: "@terminal", desc: "Log phiên terminal live" },
    { path: "problems", name: "@problems", desc: "Danh sách lỗi / diagnostics live" },
    { path: "git", name: "@git", desc: "Trạng thái git status & diff hiện tại" },
    { path: "rules", name: "@rules", desc: "Luật dự án AGENTS.md / GEMINI.md" },
    { path: "mcp", name: "@mcp", desc: `Danh sách ${REMOTE_MCP_TOOLS.length} công cụ MCP & Policy` },
    { path: "conv", name: "@conv", desc: "Lịch sử cuộc trò chuyện Antigravity hiện tại" },
  ];
  const out = [];
  for (const sp of specials) {
    if (!q || sp.path.includes(q) || sp.desc.toLowerCase().includes(q)) {
      out.push(sp);
    }
  }
  if (!q || q.startsWith("conv")) {
    const convQ = q.startsWith("conv:") ? q.slice(5) : "";
    for (const c of listRecentBrainConvs(4)) {
      const short = c.id.slice(0, 8);
      if (!convQ || c.id.toLowerCase().startsWith(convQ)) {
        out.push({ path: `conv:${short}`, name: `@conv:${short}`, desc: "Hội thoại Antigravity cũ" });
      }
    }
  }
  if (!q || q.startsWith("skill") || q.length >= 2) {
    const skQ = q.startsWith("skill:") ? q.slice(6) : (q === "skill" || q === "skills" ? "" : q);
    const sks = discoverInstalledSkills(PLUGIN_DIR).filter((s) => !skQ || s.name.toLowerCase().includes(skQ)).slice(0, 6);
    for (const s of sks) {
      out.push({ path: `skill:${s.name}`, name: `@skill:${s.name}`, desc: (s.description || s.scope).slice(0, 70) });
    }
  }
  const files = listWorkspaceFiles(q, limit).map((f) => ({ path: f.path, name: f.name, desc: f.path }));
  return [...out, ...files].slice(0, limit);
}

function normalizeMountPath(p) {
  let s = String(p || DEFAULT_MOUNT_PATH).trim();
  if (!s.startsWith("/")) s = "/" + s;
  s = s.replace(/\/+$/, "");
  if (!s || s === "/") return DEFAULT_MOUNT_PATH;
  return s;
}

const state = loadState();
initSchedules(PLUGIN_DIR, WORKSPACE_DIR, emitBusEvent);
let bridgeServer = null;
let bridgeRunning = false;
let bridgeError = null;
let lastTailscaleHealth = { running: false, funnelActive: false, wellKnownActive: false, dnsName: "", checkedAt: 0 };
let funnelEnsureBusy = false;

async function ensureTailscaleFunnelHealth() {
  if (funnelEnsureBusy) return lastTailscaleHealth;
  funnelEnsureBusy = true;
  try {
    const info = await getTailscaleInfo();
    const routes = Array.isArray(info.existingRoutes) ? info.existingRoutes : [];
    const targetProxy = `http://127.0.0.1:${state.port}`;
    const hasAgyFunnel = routes.some(
      (r) => (r.path === state.mountPath || r.path === state.mountPath + "/") && r.funnel && String(r.proxy || "").includes(`:${state.port}`)
    );
    const hasWkFunnel = routes.some(
      (r) => (r.path === "/.well-known" || r.path === "/.well-known/") && r.funnel && String(r.proxy || "").includes(`:${state.port}`)
    );
    if (info.installed && info.running && (!hasAgyFunnel || !hasWkFunnel)) {
      logHttp("TAILSCALE", "auto-heal-funnel", 200, `remounting ${state.mountPath} + /.well-known -> ${targetProxy}`);
      if (!hasWkFunnel) {
        await execTailscale(["funnel", "--bg", "--set-path=/.well-known", targetProxy], 15000);
      }
      if (!hasAgyFunnel) {
        await execTailscale(["funnel", "--bg", `--set-path=${state.mountPath}`, targetProxy], 15000);
      }
      const after = await getTailscaleInfo();
      const afterRoutes = Array.isArray(after.existingRoutes) ? after.existingRoutes : [];
      lastTailscaleHealth = {
        running: Boolean(after.running),
        funnelActive: afterRoutes.some((r) => (r.path === state.mountPath || r.path === state.mountPath + "/") && r.funnel),
        wellKnownActive: afterRoutes.some((r) => (r.path === "/.well-known" || r.path === "/.well-known/") && r.funnel),
        dnsName: after.dnsName || "",
        checkedAt: Date.now(),
      };
    } else {
      lastTailscaleHealth = {
        running: Boolean(info.running),
        funnelActive: hasAgyFunnel,
        wellKnownActive: hasWkFunnel,
        dnsName: info.dnsName || "",
        checkedAt: Date.now(),
      };
    }
  } catch (err) {
    logHttp("TAILSCALE", "auto-heal-err", 500, String(err?.message || err));
  } finally {
    funnelEnsureBusy = false;
  }
  return lastTailscaleHealth;
}

function findTailscaleBin() {
  if (process.env.AGY_TAILSCALE_BIN && fs.existsSync(process.env.AGY_TAILSCALE_BIN)) {
    return process.env.AGY_TAILSCALE_BIN;
  }
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Tailscale\\tailscale.exe",
      "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } else if (process.platform === "darwin") {
    const candidates = [
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/usr/bin/tailscale",
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } else {
    const candidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return "tailscale";
}

function execTailscale(args, timeoutMs = 10000) {
  const bin = findTailscaleBin();
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
        error: err ? err.message : null,
      });
    });
  });
}

async function getTailscaleInfo() {
  const statusRes = await execTailscale(["status", "--json"], 6000);
  const serveRes = await execTailscale(["serve", "status", "--json"], 6000);

  let installed = true;
  let running = false;
  let backendState = "Unknown";
  let dnsName = "";
  let hostName = "";
  let ips = [];

  if (!statusRes.ok && /ENOENT|not recognized/i.test(`${statusRes.error} ${statusRes.stderr}`)) {
    installed = false;
  } else if (statusRes.stdout) {
    try {
      const json = JSON.parse(statusRes.stdout);
      backendState = json.BackendState || "Unknown";
      running = backendState === "Running";
      ips = Array.isArray(json.TailscaleIPs) ? json.TailscaleIPs : [];
      if (json.Self) {
        hostName = json.Self.HostName || "";
        dnsName = String(json.Self.DNSName || "").replace(/\.$/, "");
      }
    } catch {
      backendState = "ParseError";
    }
  }

  let serveConfig = null;
  let mountActive = false;
  let mountMode = "off";
  const existingRoutes = [];

  if (serveRes.ok && serveRes.stdout && serveRes.stdout !== "{}") {
    try {
      serveConfig = JSON.parse(serveRes.stdout);
      const web = serveConfig.Web || {};
      const allowFunnel = serveConfig.AllowFunnel || {};
      for (const [hostPort, cfg] of Object.entries(web)) {
        const isFunnel = Boolean(allowFunnel[hostPort]);
        const handlers = (cfg && cfg.Handlers) || {};
        for (const [routePath, handler] of Object.entries(handlers)) {
          const proxy = handler && handler.Proxy ? handler.Proxy : "";
          existingRoutes.push({
            hostPort,
            path: routePath,
            proxy,
            funnel: isFunnel,
          });
          if (routePath === state.mountPath || routePath === state.mountPath + "/") {
            mountActive = true;
            mountMode = isFunnel ? "funnel" : "serve";
          }
        }
      }
    } catch {
      // ignore parse error
    }
  }

  const baseUrl = dnsName ? `https://${dnsName}` : "";
  const publicUrl = baseUrl ? `${baseUrl}${state.mountPath}` : "";
  const localUrl = `http://127.0.0.1:${state.port}`;

  return {
    installed,
    running,
    backendState,
    hostName,
    dnsName,
    ips,
    baseUrl,
    publicUrl,
    localUrl,
    mountPath: state.mountPath,
    mountActive,
    mountMode,
    existingRoutes,
  };
}

async function forwardPromptToAntigravity(text, meta = {}) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) {
    return { forwarded: false, reason: "Không có ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN trong tiến trình MCP." };
  }
  try {
    const body = {
      title: meta.title || `Remote: ${text.slice(0, 40)}`,
      model: meta.model || "flash",
      tags: ["tailscale-bridge"],
      prompt: [{ text }],
    };
    if (process.env.ANTIGRAVITY_PROJECT_ID) {
      body.projectId = process.env.ANTIGRAVITY_PROJECT_ID;
    }
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    if (!res.ok) {
      return { forwarded: false, reason: `HTTP ${res.status}: ${raw.slice(0, 200)}` };
    }
    const parsed = JSON.parse(raw);
    return {
      forwarded: true,
      conversationId: parsed?.conversation?.id || null,
    };
  } catch (err) {
    return { forwarded: false, reason: err?.message || String(err) };
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data, null, 2);
  const reqOrigin = String(res?.req?.headers?.origin || "").trim();
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,Accept,Mcp-Session-Id,MCP-Protocol-Version",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    Vary: "Origin",
    ...extraHeaders,
  };
  if (reqOrigin && isAllowedLocalOrigin(reqOrigin)) {
    headers["Access-Control-Allow-Origin"] = reqOrigin;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limit) {
        reject(new Error(`Payload quá lớn (>${Math.round(limit / 1024)}KB)`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function checkAuth(req) {
  if (!state.token) return true;
  const auth = String(req.headers.authorization || "");
  return timingSafeStrEq(auth, `Bearer ${state.token}`);
}

function timingSafeStrEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function handleRemoteMcpRpc(rpc) {
  if (!rpc || typeof rpc !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id, method, params } = rpc;
  const isNotification = id === undefined || id === null;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }
  if (isNotification) return null;

  if (method === "server/discover") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        name: "antigravity-mcp",
        version: "1.0.0",
        capabilities: { tools: { listChanged: false } },
      },
    };
  }
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "antigravity-mcp", version: "1.0.0" },
        instructions: buildMcpInitializeInstructions(),
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: REMOTE_MCP_TOOLS } };
  }
  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments || {};
    const result = await executeRemoteTool(toolName, args, {
      pluginDir: PLUGIN_DIR,
      state,
      saveState,
      getTailscaleInfo,
      emitBus: emitBusEvent,
      geminiBrowser,
    });
    return { jsonrpc: "2.0", id, result };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

function startBridgeServer() {
  if (bridgeRunning && bridgeServer) {
    return Promise.resolve({ ok: true, running: true, port: state.port });
  }
  return new Promise((resolve) => {
    bridgeError = null;
    const srv = http.createServer(async (req, res) => {
      const reqOrigin = String(req.headers.origin || "").trim();
      const allowOrigin = isAllowedLocalOrigin(reqOrigin) ? reqOrigin : "";
      if (req.method === "OPTIONS") {
        const optHeaders = {
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,Authorization,Accept,Mcp-Session-Id,MCP-Protocol-Version",
          Vary: "Origin",
        };
        if (allowOrigin) optHeaders["Access-Control-Allow-Origin"] = allowOrigin;
        res.writeHead(204, optHeaders);
        res.end();
        return;
      }

      const rawUrl = String(req.url || "/").split("?")[0];
      const normalized = rawUrl.replace(/\/+$/, "") || "/";
      const ua = String(req.headers["user-agent"] || "").slice(0, 60);

      // Mọi đường dẫn .well-known trả 404 sạch (giống ASA _SecurityMiddleware), tuyệt đối không trả 502/401
      if (normalized.startsWith("/.well-known") || normalized.includes("/.well-known/")) {
        logHttp(req.method, rawUrl, 404, `ua="${ua}"`);
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        res.end("");
        return;
      }

      // Accept both direct paths (/send, /<token>/mcp) and mounted paths (/agy/send, /agy/<token>/mcp)
      const stripMount = (p) => {
        if (p === state.mountPath) return "/";
        if (p.startsWith(state.mountPath + "/")) return p.slice(state.mountPath.length) || "/";
        return p;
      };
      const route = stripMount(normalized);

      // Internal control endpoint (chỉ từ 127.0.0.1 và Origin nội bộ) để UI MCP đồng bộ Stop với --daemon
      const isDirectLocal =
        !req.headers["x-forwarded-for"] &&
        !req.headers["tailscale-user-login"] &&
        isAllowedLocalOrigin(reqOrigin) &&
        (req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1");

      if (isDirectLocal && req.method === "POST" && route === "/_internal/shutdown") {
        sendJson(res, 200, { ok: true, stopping: true });
        setTimeout(async () => {
          await stopBridgeServer();
          if (IS_DAEMON) process.exit(0);
        }, 50);
        return;
      }

      // Stateless Streamable HTTP MCP Endpoint (chuẩn ASA: secret token nằm trong path /<token>/mcp, không trả 401 để Gemini Web kết nối trực tiếp không đòi OAuth)
      const mcpMatch = route.match(/^\/([^/]+)\/mcp$/);
      if (mcpMatch) {
        const suppliedToken = mcpMatch[1];
        if (!timingSafeStrEq(suppliedToken, state.token)) {
          logHttp(req.method, rawUrl, 404, `bad-token ua="${ua}"`);
          res.writeHead(404, {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          });
          res.end("");
          return;
        }
        if (req.method === "GET" || req.method === "DELETE" || req.method === "HEAD") {
          logHttp(req.method, rawUrl, 405, `ua="${ua}"`);
          res.writeHead(405, {
            Allow: "POST, OPTIONS",
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          });
          res.end("");
          return;
        }
        if (req.method === "POST") {
          try {
            const raw = await readBody(req, 512 * 1024);
            const parsed = raw ? JSON.parse(raw) : null;
            const rpcMethod = Array.isArray(parsed) ? parsed.map((p) => p?.method).join(",") : (parsed?.method || "");
            if (Array.isArray(parsed)) {
              const responses = [];
              for (const item of parsed) {
                const r = await handleRemoteMcpRpc(item);
                if (r) responses.push(r);
              }
              if (!responses.length) {
                logHttp(req.method, rawUrl, 202, `rpc=${rpcMethod} ua="${ua}"`);
                res.writeHead(202, { "Cache-Control": "no-store" });
                res.end("");
                return;
              }
              logHttp(req.method, rawUrl, 200, `rpc=${rpcMethod} ua="${ua}"`);
              return sendJson(res, 200, responses);
            }
            const reply = await handleRemoteMcpRpc(parsed);
            if (!reply) {
              logHttp(req.method, rawUrl, 202, `rpc=${rpcMethod} ua="${ua}"`);
              res.writeHead(202, { "Cache-Control": "no-store" });
              res.end("");
              return;
            }
            logHttp(req.method, rawUrl, 200, `rpc=${rpcMethod} ua="${ua}"`);
            return sendJson(res, 200, reply);
          } catch (err) {
            logHttp(req.method, rawUrl, 400, `err="${err?.message || err}"`);
            return sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: err?.message || "Parse error" },
            });
          }
        }
      }

      if (req.method === "GET" && (route === "/" || route === "/health")) {
        return sendJson(res, 200, {
          ok: true,
          service: "antigravity-tailscale-bridge",
          port: state.port,
          mountPath: state.mountPath,
          epoch: BUS_EPOCH,
          messagesCount: state.messages.length,
          tailscale: lastTailscaleHealth,
        });
      }

      if (route.startsWith("/gemini/")) {
        if (!isDirectLocal && !checkAuth(req)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized: thiếu hoặc sai Bearer token." });
        }
        try {
          if (req.method === "GET" && route === "/gemini/status") {
            if (!geminiBrowser._lastSelectedModel && state.geminiModel) {
              geminiBrowser._lastSelectedModel = state.geminiModel;
            }
            const st = await geminiBrowser.status();
            return sendJson(res, 200, {
              ok: true,
              gemini: st,
              mcpAlias: state.mcpAlias,
              geminiModel: state.geminiModel,
              geminiEffort: state.geminiEffort,
              busSeq,
              busEpoch: BUS_EPOCH,
              tailscale: lastTailscaleHealth,
            });
          }
          if (req.method === "POST" && route === "/gemini/model") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const validModels = ["carbon", "neon", "helium", "carbon_task", "neon_task", "helium_task"];
            const model = validModels.includes(String(payload.model || "").toLowerCase())
              ? String(payload.model).toLowerCase()
              : "carbon_task";
            const isTask = model.endsWith("_task");
            const effort = isTask
              ? "task"
              : (["low", "medium", "high"].includes(String(payload.effort || "").toLowerCase())
                  ? String(payload.effort).toLowerCase()
                  : (["low", "medium", "high"].includes(state.geminiEffort) ? state.geminiEffort : "medium"));
            state.geminiModel = model;
            state.geminiEffort = effort;
            saveState(state);
            const resSel = await geminiBrowser.selectModel(model, effort);
            return sendJson(res, 200, { ...resSel, geminiModel: model, geminiEffort: effort });
          }
          if (req.method === "GET" && route === "/gemini/usage") {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            const force = u.searchParams.get("refresh") === "1";
            const usage = await geminiBrowser.getUsage({ force });
            return sendJson(res, 200, usage);
          }
          if (req.method === "GET" && route === "/gemini/conv-timeline") {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            const cid = u.searchParams.get("conversationId") || "";
            return sendJson(res, 200, readAntigravityTimeline(cid));
          }
          if (req.method === "GET" && route === "/gemini/history") {
            return sendJson(res, 200, { ok: true, turnsByConv: loadChatHistory() });
          }
          if (req.method === "POST" && route === "/gemini/history") {
            const raw = await readBody(req, 8 * 1024 * 1024);
            const payload = raw ? JSON.parse(raw) : {};
            if (payload && payload.turnsByConv && typeof payload.turnsByConv === "object") {
              saveChatHistory(payload.turnsByConv);
            }
            return sendJson(res, 200, { ok: true });
          }
          if (req.method === "GET" && route === "/gemini/events") {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            const reqEpoch = u.searchParams.get("epoch") || "";
            const reqTurnId = u.searchParams.get("turnId") || "";
            const rawSince = Number(u.searchParams.get("since") || "0") || 0;
            const since = (reqEpoch && reqEpoch !== BUS_EPOCH) ? 0 : rawSince;
            const list = busEvents.filter((e) => {
              if (e.id <= since) return false;
              if (reqTurnId) return String(e.turnId || "") === reqTurnId;
              return true;
            });
            return sendJson(res, 200, {
              ok: true,
              events: list,
              lastId: busSeq,
              epoch: BUS_EPOCH,
              busy: geminiBrowser.busy,
              mcpAlias: state.mcpAlias,
            });
          }
          if (req.method === "POST" && route === "/gemini/config") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            if (typeof payload.mcpAlias === "string" && payload.mcpAlias.trim()) {
              state.mcpAlias = payload.mcpAlias.trim().replace(/^@+/, "");
              saveState(state);
            }
            return sendJson(res, 200, { ok: true, mcpAlias: state.mcpAlias });
          }
          if (req.method === "POST" && route === "/gemini/launch") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const validModels = ["carbon", "neon", "helium", "carbon_task", "neon_task", "helium_task"];
            if (payload.model && validModels.includes(String(payload.model).toLowerCase())) {
              state.geminiModel = String(payload.model).toLowerCase();
              state.geminiEffort = state.geminiModel.endsWith("_task")
                ? "task"
                : (["low", "medium", "high"].includes(String(payload.effort || "").toLowerCase())
                    ? String(payload.effort).toLowerCase()
                    : (["low", "medium", "high"].includes(state.geminiEffort) ? state.geminiEffort : "medium"));
              saveState(state);
            }
            const bounds = payload.bounds && typeof payload.bounds === "object" ? payload.bounds : null;
            if (payload.fast && (await geminiBrowser.cdpAlive())) {
              await geminiBrowser.setWindowVisible(Boolean(payload.visible), bounds);
              return sendJson(res, 200, {
                ok: true,
                fast: true,
                gemini: { running: true, visible: Boolean(payload.visible), port: geminiBrowser.port, busy: geminiBrowser.busy },
              });
            }
            const st = await geminiBrowser.launch({ visible: Boolean(payload.visible), bounds });
            let appliedModel = null;
            if (payload.applyModel !== false && st && st.running) {
              appliedModel = await geminiBrowser.selectModel(state.geminiModel, state.geminiEffort, {
                preserveConversation: Boolean(payload.preserveConversation),
              }).catch(() => null);
            }
            return sendJson(res, 200, {
              ok: true,
              gemini: st,
              appliedModel,
              geminiModel: state.geminiModel,
              geminiEffort: state.geminiEffort,
              mcpAlias: state.mcpAlias,
            });
          }
          if (req.method === "POST" && route === "/gemini/new") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const st = await geminiBrowser.newChat({ onlyIfRunning: Boolean(payload.onlyIfRunning) });
            if (st && st.running && !st.skipped && st.ready) {
              await geminiBrowser.selectModel(state.geminiModel, state.geminiEffort).catch(() => {});
            }
            return sendJson(res, 200, { ok: true, gemini: st, geminiModel: state.geminiModel, geminiEffort: state.geminiEffort });
          }
          if (req.method === "POST" && route === "/gemini/close") {
            const st = await geminiBrowser.close();
            return sendJson(res, 200, { ok: true, gemini: st });
          }
          if (req.method === "POST" && route === "/gemini/stop") {
            const cancelledPrompts = cancelAllInteractivePrompts();
            const killedProcs = killAllActiveSubprocesses();
            const st = await geminiBrowser.stop();
            return sendJson(res, 200, { ...st, cancelledPrompts, killedProcs });
          }
          if (req.method === "POST" && route === "/gemini/create-conv") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const created = await createEmptyConversation(PLUGIN_DIR, {
              title: payload.title || "",
              projectId: payload.projectId || "",
            });
            if (!created || !created.ok) {
              logHttp("POST", "/gemini/create-conv", 500, String(created?.error || "failed"));
            }
            return sendJson(res, 200, created);
          }
          if (req.method === "POST" && route === "/gemini/draft") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const text = String(payload.text || "");
            if (!text.trim()) {
              const r = await geminiBrowser.syncDraft("");
              return sendJson(res, 200, r);
            }
            const alias = typeof payload.mcpAlias === "string" && payload.mcpAlias.trim()
              ? payload.mcpAlias.trim().replace(/^@+/, "")
              : state.mcpAlias;
            const isTaskDraft = String(state.geminiModel || "").endsWith("_task");
            const formatted = formatMcpPrompt(text, alias, "", { isTaskModel: isTaskDraft });
            const r = await geminiBrowser.syncDraft(formatted);
            return sendJson(res, 200, r);
          }
          if (req.method === "GET" && route === "/gemini/files") {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            const q = u.searchParams.get("q") || "";
            const limit = Number(u.searchParams.get("limit") || "25") || 25;
            return sendJson(res, 200, { ok: true, files: listRichMentions(q, limit), workspaceDir: getWorkspaceDir() });
          }
          if (req.method === "GET" && route === "/gemini/policy") {
            return sendJson(res, 200, { ok: true, policy: loadPolicy(PLUGIN_DIR, getWorkspaceDir()) });
          }
          if (req.method === "POST" && route === "/gemini/policy") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const next = savePolicy(PLUGIN_DIR, payload, getWorkspaceDir());
            return sendJson(res, 200, { ok: true, policy: next });
          }
          if (req.method === "GET" && route === "/gemini/ide-context") {
            return sendJson(res, 200, { ok: true, context: getLiveIdeContext() });
          }
          if (req.method === "POST" && route === "/gemini/ide-context") {
            const raw = await readBody(req, 256 * 1024);
            const payload = raw ? JSON.parse(raw) : {};
            const updated = updateLiveIdeContext(payload);
            return sendJson(res, 200, { ok: true, updatedAt: updated.updatedAt });
          }
          if (req.method === "GET" && route === "/gemini/media") {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            const rawPath = String(u.searchParams.get("path") || "").trim();
            if (!rawPath) return sendJson(res, 400, { ok: false, error: "Thiếu path." });
            const resolved = path.resolve(rawPath);
            const low = resolved.toLowerCase();
            const allowedRoots = [
              path.resolve(BRAIN_ROOT).toLowerCase(),
              path.resolve(PLUGIN_DIR, "generated_images").toLowerCase(),
              path.resolve(PLUGIN_DIR, "screenshots").toLowerCase(),
            ];
            const isAllowed = allowedRoots.some((r) => low.startsWith(r + path.sep));
            const ext = path.extname(low);
            const mimeMap = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml" };
            if (!isAllowed || !mimeMap[ext] || !fs.existsSync(resolved)) {
              return sendJson(res, 404, { ok: false, error: "Media không tồn tại hoặc ngoài phạm vi cho phép." });
            }
            const buf = fs.readFileSync(resolved);
            const mediaHeaders = {
              "Content-Type": mimeMap[ext],
              "Content-Length": buf.length,
              "Cache-Control": "no-store",
              Vary: "Origin",
            };
            if (allowOrigin) mediaHeaders["Access-Control-Allow-Origin"] = allowOrigin;
            res.writeHead(200, mediaHeaders);
            res.end(buf);
            return;
          }
          if (req.method === "GET" && route === "/gemini/prompts") {
            return sendJson(res, 200, { ok: true, prompts: listPendingPrompts() });
          }
          if (req.method === "POST" && route === "/gemini/prompt/respond") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const r = resolveInteractivePrompt(payload.promptId, {
              approved: Boolean(payload.approved),
              alwaysAllow: Boolean(payload.alwaysAllow),
              selected: payload.selected ?? null,
              note: String(payload.note || "").slice(0, 500),
            });
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (req.method === "POST" && route === "/gemini/checkpoint/revert-hunk") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const r = revertSingleHunk(PLUGIN_DIR, payload.turnId || "", payload.filePath || "", payload.hunkId);
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (req.method === "GET" && route === "/gemini/diff") {
            const u = new URL(req.url || "/", "http://127.0.0.1");
            const tid = u.searchParams.get("turnId") || "";
            return sendJson(res, 200, getTurnDiff(PLUGIN_DIR, tid, getWorkspaceDir()));
          }
          if (req.method === "GET" && route === "/gemini/checkpoints") {
            return sendJson(res, 200, { ok: true, checkpoints: listCheckpoints(PLUGIN_DIR, 20) });
          }
          if (req.method === "POST" && route === "/gemini/checkpoint/revert") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const r = revertCheckpoint(PLUGIN_DIR, payload.turnId || "", payload.filePath || "");
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (req.method === "POST" && route === "/gemini/checkpoint/keep") {
            const raw = await readBody(req);
            const payload = raw ? JSON.parse(raw) : {};
            const r = keepCheckpoint(PLUGIN_DIR, payload.turnId || "");
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (req.method === "POST" && route === "/gemini/chat") {
            const raw = await readBody(req, 25 * 1024 * 1024);
            const payload = raw ? JSON.parse(raw) : {};
            const savedAttachments = saveIncomingAttachments(payload.attachments);
            const rawMsg = String(payload.message || payload.text || "").trim();
            const message = rawMsg || (savedAttachments.length ? "Hãy phân tích các tệp/ảnh đính kèm sau." : "");
            if (!message && !savedAttachments.length) {
              return sendJson(res, 400, { ok: false, error: "Thiếu trường 'message' hoặc tệp đính kèm." });
            }
            const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
            const turnId = beginTurnCheckpoint(PLUGIN_DIR, payload.turnId || `turn_${Date.now()}`, convId);
            if (convId) {
              state.activeConversationId = convId;
            }
            if (payload.ideContext && typeof payload.ideContext === "object") {
              updateLiveIdeContext(payload.ideContext);
            }
            // Chỉ gắn ngữ cảnh khi người dùng chủ động @mention tệp/terminal/problems; rules & hướng dẫn MCP đã nằm gọn trong MCP initialize.instructions
            const mentionBlock = buildMentionContextBlock(message, payload.mentions, { convId, ideContext: payload.ideContext });
            const preTurnHook = await runLifecycleHooks(PLUGIN_DIR, "pre_turn", { turnId, conversationId: convId, message: message.slice(0, 400) }, getWorkspaceDir()).catch(() => ({ blocked: false }));
            if (preTurnHook && preTurnHook.blocked) {
              return sendJson(res, 200, { ok: false, error: `Bị chặn bởi pre_turn hook: ${preTurnHook.reason}`, turnId });
            }
            const alias = typeof payload.mcpAlias === "string" && payload.mcpAlias.trim()
              ? payload.mcpAlias.trim().replace(/^@+/, "")
              : state.mcpAlias;
            const isTaskModel = String(state.geminiModel || "").endsWith("_task");
            const formatted = payload.raw ? message : formatMcpPrompt(message, alias, mentionBlock, { isTaskModel });
            const startSeq = busSeq;
            const MAX_TASK_ROUNDS = isTaskModel ? 5 : 1;
            let result = null;
            let currentPrompt = formatted;
            let currentAtts = savedAttachments.map((a) => a.path);
            let roundsExecuted = 0;

            currentActiveTurnId = String(turnId || "");
            try {
              for (let round = 1; round <= MAX_TASK_ROUNDS; round += 1) {
                roundsExecuted = round;
                const roundStartSeq = busSeq;
                result = await geminiBrowser.sendAndWait(currentPrompt, {
                  timeoutMs: isTaskModel ? 600000 : 300000,
                  attachments: currentAtts,
                  onStatus: (text) => emitBusEvent("status", { text, turnId: currentActiveTurnId }),
                  hasBusReply: () => busEvents.some((e) => e.id > roundStartSeq && e.turnId === currentActiveTurnId && e.kind === "assistant"),
                  hasRecentToolActivity: () =>
                    busEvents.some(
                      (e) =>
                        e.id > roundStartSeq &&
                        e.turnId === currentActiveTurnId &&
                        (e.kind === "tool" || e.kind === "tool_done" || e.kind === "plan") &&
                        Date.now() - (e.timestamp || 0) < 25000
                    ),
                });
                currentAtts = [];

                if (!isTaskModel || round >= MAX_TASK_ROUNDS) break;
                if (!result || result.stopped || result.needLogin || geminiBrowser._stopRequested) break;

                const roundEvs = busEvents.filter((e) => e.id > roundStartSeq && e.turnId === currentActiveTurnId);
                const roundHasAssistant = roundEvs.some((e) => e.kind === "assistant");
                const roundTools = roundEvs.filter((e) => e.kind === "tool");
                const rawReplyText = String(result?.reply || "").trim();
                const rawErrText = String(result?.error || "").trim();
                if (/chrome gemini web đã đóng/i.test(rawErrText)) break;

                const hitToolQuota = /0 lượt gọi tool|chạm trần hạn mức gọi công cụ|tool call limit|out of tool calls|no tool calls remaining/i.test(`${rawReplyText}\n${rawErrText}`);
                if (hitToolQuota) {
                  emitBusEvent("status", { text: "Phiên Gemini Web đã chạm trần tool call — hãy mở New Chat để reset quota.", turnId: currentActiveTurnId });
                  break;
                }

                const emptyStopped = !result.ok && /đã dừng xử lý nhưng không trả về nội dung/i.test(rawErrText);
                const ranToolsWithoutReply = roundTools.length > 0 && !roundHasAssistant && (!rawReplyText || rawReplyText.length < 180);
                const explicitAskContinue = !roundHasAssistant && /(?:gõ|nhập|type|say)\s+[`"']?continue[`"']?|tiếp tục ở lượt sau|chưa hoàn tất/i.test(rawReplyText);
                if (!result.ok && !roundHasAssistant && !emptyStopped && !ranToolsWithoutReply) break;

                const turnEvs = busEvents.filter((e) => e.id > startSeq && e.turnId === currentActiveTurnId);
                const planEvs = turnEvs.filter((e) => e.kind === "plan" && Array.isArray(e.steps));
                const latestPlan = planEvs.length ? planEvs[planEvs.length - 1].steps : [];
                const unfinishedSteps = latestPlan.filter((s) => s.status === "pending" || s.status === "in_progress");

                const verifyEvs = turnEvs.filter(
                  (e) => e.kind === "tool_done" && (e.tool === "get_diagnostics" || e.tool === "run_command")
                );
                const lastVerify = verifyEvs.length ? verifyEvs[verifyEvs.length - 1] : null;
                const lastCheckFailed = Boolean(lastVerify && lastVerify.ok === false);

                if (!unfinishedSteps.length && !lastCheckFailed && !emptyStopped && !ranToolsWithoutReply && !explicitAskContinue) break;

                if (lastCheckFailed) {
                  emitBusEvent("status", { text: `Auto-fix vòng ${round + 1}/${MAX_TASK_ROUNDS}...`, turnId: currentActiveTurnId });
                  currentPrompt = `@${alias} continue — lệnh kiểm tra/build (${lastVerify.tool}) vừa báo lỗi. Dùng batch_tools/run_command đọc lỗi, sửa file, chạy lại kiểm chứng đến khi PASS rồi gửi kết quả qua send_message.`;
                } else if (unfinishedSteps.length) {
                  const pendingNames = unfinishedSteps.map((s) => s.title).slice(0, 3).join(", ");
                  emitBusEvent("status", { text: `Tiếp tục vòng ${round + 1}/${MAX_TASK_ROUNDS}...`, turnId: currentActiveTurnId });
                  currentPrompt = `@${alias} continue — còn ${unfinishedSteps.length} bước chưa xong (${pendingNames}). Ưu tiên gom thao tác bằng batch_tools để tiết kiệm lượt tool, hoàn tất kiểm chứng rồi gửi kết quả qua send_message.`;
                } else {
                  emitBusEvent("status", { text: `Tự tiếp tục nhiệm vụ (vòng ${round + 1}/${MAX_TASK_ROUNDS})...`, turnId: currentActiveTurnId });
                  currentPrompt = `@${alias} continue — tiếp tục nhiệm vụ đang làm dở ngay từ bước vừa dừng (ưu tiên gom thao tác vào batch_tools để tiết kiệm lượt tool), hoàn tất kiểm chứng rồi gửi kết quả cuối qua send_message.`;
                }
                await new Promise((r) => setTimeout(r, 1200));
                if (geminiBrowser._stopRequested) break;
              }
            } finally {
              if (currentActiveTurnId === String(turnId || "")) {
                currentActiveTurnId = "";
              }
            }

            const mcpReplies = busEvents.filter((e) => e.id > startSeq && e.turnId === String(turnId || "") && e.kind === "assistant").map((e) => e.text).filter(Boolean);
            const mcpTools = busEvents.filter((e) => e.id > startSeq && e.turnId === String(turnId || "") && e.kind === "tool").map((e) => e.tool);
            runLifecycleHooks(PLUGIN_DIR, "post_turn", { turnId, conversationId: convId, toolsCount: mcpTools.length, ok: Boolean(mcpReplies.length || result?.ok) }, getWorkspaceDir()).catch(() => {});
            if (mcpReplies.length) {
              return sendJson(res, 200, {
                ok: true,
                via: "mcp_send_message",
                turnId,
                rounds: roundsExecuted,
                reply: mcpReplies.join("\n\n"),
                toolsUsed: mcpTools,
                attachmentsSent: savedAttachments.map((a) => ({ name: a.name, size: a.size, mimeType: a.mimeType })),
                promptSent: formatted,
                url: result?.url || "",
              });
            }
            return sendJson(res, 200, {
              ...result,
              via: "web_dom",
              turnId,
              rounds: roundsExecuted,
              toolsUsed: mcpTools,
              attachmentsSent: savedAttachments.map((a) => ({ name: a.name, size: a.size, mimeType: a.mimeType })),
              promptSent: formatted,
            });
          }
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === "GET" && route === "/messages") {
        if (!checkAuth(req)) {
          logHttp(req.method, rawUrl, 401, "messages-auth");
          return sendJson(res, 401, { ok: false, error: "Unauthorized: thiếu hoặc sai Bearer token." });
        }
        return sendJson(res, 200, { ok: true, messages: state.messages });
      }

      if (req.method === "POST" && route === "/send") {
        if (!checkAuth(req)) {
          logHttp(req.method, rawUrl, 401, "send-auth");
          return sendJson(res, 401, { ok: false, error: "Unauthorized: thiếu hoặc sai Bearer token." });
        }
        try {
          const raw = await readBody(req);
          const payload = raw ? JSON.parse(raw) : {};
          const message = String(payload.message || payload.text || "").trim();
          if (!message) {
            return sendJson(res, 400, { ok: false, error: "Thiếu trường 'message'." });
          }

          let forward = { forwarded: false, reason: "Chế độ chỉ lưu inbox." };
          if (state.forwardToConversation) {
            forward = await forwardPromptToAntigravity(message, payload);
          }

          const entry = {
            id: crypto.randomUUID(),
            text: message,
            source: String(payload.source || "remote"),
            timestamp: new Date().toISOString(),
            forwarded: Boolean(forward.forwarded),
            conversationId: forward.conversationId || null,
            note: forward.reason || null,
          };
          state.messages.push(entry);
          if (state.messages.length > 100) state.messages.shift();
          saveState(state);

          return sendJson(res, 200, {
            ok: true,
            reply: forward.forwarded
              ? `Đã chuyển vào Antigravity (${forward.conversationId || "new conversation"}).`
              : `Đã nhận tin nhắn (${entry.id.slice(0, 8)}).`,
            entry,
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      logHttp(req.method, rawUrl, 404, `not-found ua="${ua}"`);
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end("");
      return;
    });

    srv.on("error", (err) => {
      bridgeError = err?.message || String(err);
      bridgeRunning = false;
      bridgeServer = null;
      resolve({ ok: false, running: false, error: bridgeError });
    });

    srv.listen(state.port, "127.0.0.1", () => {
      bridgeServer = srv;
      bridgeRunning = true;
      resolve({ ok: true, running: true, port: state.port });
    });
  });
}

async function probeBridgeListening() {
  if (bridgeRunning && bridgeServer) return true;
  try {
    const r = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function stopBridgeServer() {
  if (bridgeServer) {
    return new Promise((resolve) => {
      const s = bridgeServer;
      bridgeServer = null;
      bridgeRunning = false;
      s.close(() => {
        resolve({ ok: true, running: false });
      });
      if (typeof s.closeAllConnections === "function") {
        try { s.closeAllConnections(); } catch {}
      }
    });
  }
  if (await probeBridgeListening()) {
    try {
      await fetch(`http://127.0.0.1:${state.port}/_internal/shutdown`, {
        method: "POST",
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      // ignore
    }
  }
  bridgeRunning = false;
  return { ok: true, running: false };
}

async function ensureBridgeRunning() {
  if (await probeBridgeListening()) {
    return { ok: true, running: true, port: state.port };
  }
  return await startBridgeServer();
}

async function buildSnapshot() {
  // Đọc lại state mới nhất từ đĩa phòng trường hợp daemon đã nhận message hoặc đổi token
  const disk = loadState();
  state.token = disk.token;
  state.messages = disk.messages;
  const [ts, gm, alive] = await Promise.all([getTailscaleInfo(), geminiBrowser.status(), probeBridgeListening()]);
  const mcpBase = ts.publicUrl || `http://127.0.0.1:${state.port}`;
  const mcpUrl = `${mcpBase}/${state.token}/mcp`;
  return {
    bridge: {
      running: alive,
      port: state.port,
      mountPath: state.mountPath,
      localUrl: `http://127.0.0.1:${state.port}`,
      mcpUrl,
      sendUrl: mcpUrl,
      healthUrl: ts.publicUrl ? `${ts.publicUrl}/health` : `http://127.0.0.1:${state.port}/health`,
      token: state.token,
      forwardToConversation: state.forwardToConversation,
      error: alive ? null : bridgeError,
    },
    tailscale: ts,
    gemini: gm,
    messages: state.messages.slice(-30).reverse(),
  };
}

async function setTailscaleExpose(mode) {
  const m = String(mode || "off").toLowerCase();
  const mount = state.mountPath;
  const target = `http://127.0.0.1:${state.port}`;

  if (m === "off") {
    await execTailscale(["serve", "--set-path=/.well-known", "off"], 10000);
    return await execTailscale(["serve", `--set-path=${mount}`, "off"], 10000);
  }
  if (m === "serve") {
    await execTailscale(["serve", "--bg", "--set-path=/.well-known", target], 15000);
    return await execTailscale(["serve", "--bg", `--set-path=${mount}`, target], 15000);
  }
  if (m === "funnel") {
    await execTailscale(["funnel", "--bg", "--set-path=/.well-known", target], 15000);
    return await execTailscale(["funnel", "--bg", `--set-path=${mount}`, target], 15000);
  }
  return { ok: false, error: `Chế độ không hợp lệ: ${mode} (chỉ nhận serve, funnel, off)` };
}

function buildAppHtml() {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Tailscale Bridge</title>
<style>
  :root {
    --bg: var(--color-background-primary, #131314);
    --surface: var(--color-background-secondary, #1b1b1e);
    --surface-hover: var(--color-background-tertiary, #252529);
    --line: var(--color-border-primary, rgba(255, 255, 255, 0.08));
    --line-soft: var(--color-border-secondary, rgba(255, 255, 255, 0.055));
    --fg: var(--color-text-primary, #f2f2f5);
    --fg-2: var(--color-text-secondary, #a1a1aa);
    --fg-3: var(--color-text-tertiary, #71717a);
    --inv-bg: var(--color-background-inverse, #f4f4f6);
    --inv-fg: var(--color-text-inverse, #111114);
    --accent: var(--color-ring-primary, #8ab4f8);
    --accent-soft: rgba(138, 180, 248, 0.12);
    --ok: var(--color-text-success, #4ade80);
    --ok-soft: rgba(74, 222, 128, 0.12);
    --warn: var(--color-text-warning, #fbbf24);
    --warn-bd: var(--color-border-warning, rgba(251, 191, 36, 0.28));
    --err: var(--color-text-danger, #f87171);
    --font: var(--font-sans, "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", sans-serif);
    --mono: "Google Sans Code", ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
  }
  html[data-theme="light"] {
    --bg: var(--color-background-primary, #ffffff);
    --surface: var(--color-background-secondary, #f6f7f9);
    --surface-hover: var(--color-background-tertiary, #eceef2);
    --line: var(--color-border-primary, rgba(0, 0, 0, 0.09));
    --line-soft: var(--color-border-secondary, rgba(0, 0, 0, 0.06));
    --fg: var(--color-text-primary, #18181b);
    --fg-2: var(--color-text-secondary, #52525b);
    --fg-3: var(--color-text-tertiary, #71717a);
    --inv-bg: var(--color-background-inverse, #18181b);
    --inv-fg: var(--color-text-inverse, #ffffff);
    --accent: var(--color-ring-primary, #1a73e8);
    --accent-soft: rgba(26, 115, 232, 0.1);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    background: var(--bg);
    color: var(--fg);
    font: 350 13px/1.5 var(--font);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  body { padding: 24px 20px 44px; }
  @media (min-width: 640px) {
    body { padding: 36px 32px 52px; }
  }
  .wrap {
    max-width: 740px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  /* Page Header — matches Antigravity Plugins / Automations / Settings */
  .header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .header-title-wrap {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .header h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 500;
    letter-spacing: -0.015em;
    line-height: 1.25;
    color: var(--fg);
  }
  .header-sub {
    font-size: 12.5px;
    font-weight: 350;
    color: var(--fg-2);
  }
  .h-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding-top: 2px;
  }

  /* Buttons — Antigravity native rounded pills */
  .pill-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 30px;
    padding: 0 12px;
    border-radius: 9999px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--fg);
    font: 450 12px/1 var(--font);
    cursor: pointer;
    white-space: nowrap;
    transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease, transform 100ms ease;
  }
  .pill-btn:hover:not(:disabled) {
    background: var(--surface-hover);
    border-color: rgba(255, 255, 255, 0.16);
  }
  html[data-theme="light"] .pill-btn:hover:not(:disabled) {
    border-color: rgba(0, 0, 0, 0.16);
  }
  .pill-btn:active:not(:disabled) { transform: scale(0.98); }
  .pill-btn:disabled { opacity: 0.4; cursor: default; pointer-events: none; }
  .pill-btn.primary {
    background: var(--inv-bg);
    color: var(--inv-fg);
    border-color: transparent;
    font-weight: 500;
  }
  .pill-btn.primary:hover:not(:disabled) { opacity: 0.9; background: var(--inv-bg); }
  .pill-btn.sm { height: 26px; padding: 0 10px; font-size: 11.5px; }
  .pill-btn svg, .ghost-btn svg { flex-shrink: 0; }

  .ghost-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border: none;
    background: transparent;
    color: var(--fg-2);
    height: 26px;
    padding: 0 9px;
    border-radius: 9999px;
    font: 450 12px/1 var(--font);
    cursor: pointer;
    white-space: nowrap;
    transition: background 120ms ease, color 120ms ease;
  }
  .ghost-btn:hover:not(:disabled) { background: var(--surface-hover); color: var(--fg); }
  .ghost-btn:disabled { opacity: 0.4; cursor: default; pointer-events: none; }

  .pill-btn:focus-visible, .ghost-btn:focus-visible, .switch:focus-visible {
    outline: 1.5px solid var(--accent);
    outline-offset: 2px;
  }

  /* Status strip */
  .notice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 14px;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--line);
    font-size: 12.5px;
    color: var(--fg);
  }
  .notice.warn { border-color: var(--warn-bd); }
  .notice-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
  }
  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 9999px;
    background: var(--fg-3);
    flex-shrink: 0;
    box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.06);
  }
  .notice.ok .status-dot {
    background: var(--ok);
    box-shadow: 0 0 0 3px var(--ok-soft);
  }
  .notice.warn .status-dot {
    background: var(--warn);
    box-shadow: 0 0 0 3px rgba(251, 191, 36, 0.14);
  }
  .notice-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--fg);
    font-weight: 400;
  }
  .notice-meta {
    color: var(--fg-2);
    font-family: var(--mono);
    font-size: 11.5px;
  }

  /* MCP Endpoint Card — sleek Antigravity surface with Gemini 4-color spark */
  .card {
    border-radius: 14px;
    background: var(--surface);
    border: 1px solid var(--line);
    overflow: hidden;
  }
  .hero {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 14px 16px;
  }
  .hero-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    flex: 1;
  }
  .hero-ico {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-hover);
    border: 1px solid var(--line);
  }
  .hero-meta { min-width: 0; flex: 1; }
  .hero-title {
    font-size: 13px;
    font-weight: 500;
    color: var(--fg);
    margin-bottom: 2px;
  }
  .hero-desc {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--fg-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Token footer row inside the same endpoint card */
  .token-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px 8px 16px;
    border-top: 1px solid var(--line-soft);
    background: rgba(255, 255, 255, 0.015);
  }
  html[data-theme="light"] .token-bar { background: rgba(0, 0, 0, 0.015); }
  .token-bar-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .token-bar-actions { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
  .token-label {
    font-size: 11.5px;
    font-weight: 450;
    color: var(--fg-3);
    flex-shrink: 0;
  }
  .token-val {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--fg-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Section header & grouped Settings card */
  .section { display: flex; flex-direction: column; gap: 8px; }
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px;
    font-size: 12px;
    font-weight: 500;
    color: var(--fg-2);
    letter-spacing: 0.01em;
  }
  .sec-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    margin-left: 6px;
    border-radius: 9999px;
    background: var(--surface-hover);
    color: var(--fg-2);
    font-size: 11px;
    font-weight: 500;
  }

  .item {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 0.9fr) auto;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--line-soft);
    transition: background 120ms ease;
  }
  .item:last-child { border-bottom: none; }
  .item:hover { background: rgba(255, 255, 255, 0.02); }
  html[data-theme="light"] .item:hover { background: rgba(0, 0, 0, 0.02); }

  .item-left {
    display: flex;
    align-items: center;
    gap: 11px;
    min-width: 0;
  }
  .item-ico {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-hover);
    color: var(--fg-2);
  }
  .item-info { min-width: 0; }
  .item-title { font-size: 13px; font-weight: 450; color: var(--fg); line-height: 1.3; }
  .item-sub { font-size: 11.5px; color: var(--fg-3); margin-top: 1px; }
  .item-mid {
    justify-self: start;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--fg-2);
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--line-soft);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  html[data-theme="light"] .item-mid { background: rgba(0, 0, 0, 0.035); }
  .item-ctl { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-shrink: 0; }

  @media (max-width: 540px) {
    .hero { flex-direction: column; align-items: stretch; gap: 10px; }
    .hero > .pill-btn { align-self: flex-start; }
    .item {
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-rows: auto auto;
      row-gap: 6px;
    }
    .item-left { grid-column: 1; grid-row: 1; }
    .item-mid { grid-column: 1; grid-row: 2; margin-left: 41px; }
    .item-ctl { grid-column: 2; grid-row: 1 / span 2; }
  }

  /* Antigravity native toggle switch */
  .switch {
    position: relative;
    display: inline-flex;
    align-items: center;
    width: 36px;
    height: 20px;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1px solid var(--line);
    cursor: pointer;
    transition: background 160ms cubic-bezier(0.4, 0, 0.2, 1), border-color 160ms ease, opacity 140ms ease;
    padding: 0;
  }
  html[data-theme="light"] .switch { background: rgba(0, 0, 0, 0.14); }
  .switch::after {
    content: "";
    width: 14px;
    height: 14px;
    border-radius: 9999px;
    background: var(--fg);
    transform: translateX(2px);
    transition: transform 160ms cubic-bezier(0.4, 0, 0.2, 1), background 160ms ease;
  }
  .switch.on {
    background: var(--inv-bg);
    border-color: transparent;
  }
  .switch.on::after {
    transform: translateX(18px);
    background: var(--inv-fg);
  }
  .switch:disabled, .switch[aria-busy="true"] { opacity: 0.45; cursor: wait; pointer-events: none; }

  /* Messages inbox */
  .msg-box { display: flex; flex-direction: column; }
  .msg {
    padding: 11px 16px;
    border-bottom: 1px solid var(--line-soft);
    font-size: 12.5px;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--fg);
  }
  .msg:last-child { border-bottom: none; }
  .msg-meta {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--fg-3);
    margin-bottom: 3px;
  }
  .empty {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: var(--fg-3);
    padding: 16px;
  }
  .toast {
    font-size: 11.5px;
    font-weight: 450;
    color: var(--accent);
    padding: 0 4px;
  }
  .toast.err { color: var(--err); }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div class="header-title-wrap">
      <h1>Tailscale Bridge</h1>
      <div class="header-sub">Local MCP bridge &amp; Tailscale HTTPS funnel for Gemini Web</div>
    </div>
    <div class="h-actions">
      <span class="toast" id="toast" role="status" aria-live="polite"></span>
      <button class="pill-btn" id="refreshBtn" type="button">
        <svg width="13" height="13" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z"/></svg>
        <span>Refresh</span>
      </button>
      <button class="pill-btn" id="newTokenBtn" type="button">
        <svg width="13" height="13" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M280-400q-33 0-56.5-23.5T200-480q0-33 23.5-56.5T280-560q33 0 56.5 23.5T360-480q0 33-23.5 56.5T280-400Zm0 160q-100 0-170-70T40-480q0-100 70-170t170-70q67 0 121.5 33t86.5 87h352l120 120-180 180-80-60-80 60-85-60h-47q-32 54-86.5 87T280-240Z"/></svg>
        <span>Rotate Token</span>
      </button>
    </div>
  </div>

  <div class="notice ok" id="tsNotice">
    <div class="notice-left">
      <span class="status-dot" id="tsDot" aria-hidden="true"></span>
      <span class="notice-text" id="tsText">Checking Tailscale...</span>
    </div>
    <button class="pill-btn sm" id="copyHealthBtn" type="button">Health URL</button>
  </div>

  <div class="card">
    <div class="hero">
      <div class="hero-left">
        <div class="hero-ico">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2C12.7 6.8 14.5 9.8 17 12H12V2Z" fill="#EA4335"/><path d="M22 12C17.2 12.7 14.2 14.5 12 17V12H22Z" fill="#4285F4"/><path d="M12 22C11.3 17.2 9.5 14.2 7 12H12V22Z" fill="#34A853"/><path d="M2 12C6.8 11.3 9.8 9.5 12 7V12H2Z" fill="#FBBC05"/></svg>
        </div>
        <div class="hero-meta">
          <div class="hero-title">MCP Server URL</div>
          <div class="hero-desc" id="sendUrl">—</div>
        </div>
      </div>
      <button class="pill-btn primary" id="copyUrlBtn" type="button">
        <svg width="13" height="13" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Z"/></svg>
        <span id="copyUrlLbl">Copy URL</span>
      </button>
    </div>
    <div class="token-bar">
      <div class="token-bar-left">
        <span class="token-label">Bearer token</span>
        <span class="token-val" id="tokenVal">—</span>
      </div>
      <div class="token-bar-actions">
        <button class="ghost-btn" id="toggleTokenBtn" type="button">Show</button>
        <button class="ghost-btn" id="copyTokenBtn" type="button">Copy</button>
      </div>
    </div>
  </div>

  <div class="section">
    <div class="sec-head">
      <span>Services<span class="sec-badge" id="activeCount">0</span></span>
    </div>
    <div class="card">
      <div class="item">
        <div class="item-left">
          <div class="item-ico">
            <svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M160-160q-33 0-56.5-23.5T80-240v-160q0-33 23.5-56.5T160-480h640q33 0 56.5 23.5T880-400v160q0 33-23.5 56.5T800-160H160Zm0-80h640v-160H160v160Zm80-40q17 0 28.5-11.5T280-320q0-17-11.5-28.5T240-360q-17 0-28.5 11.5T200-320q0 17 11.5 28.5T240-280ZM160-560q-33 0-56.5-23.5T80-640v-160q0-33 23.5-56.5T160-880h640q33 0 56.5 23.5T880-800v160q0 33-23.5 56.5T800-560H160Zm0-80h640v-160H160v160Zm80-40q17 0 28.5-11.5T280-720q0-17-11.5-28.5T240-760q-17 0-28.5 11.5T200-720q0 17 11.5 28.5T240-680Z"/></svg>
          </div>
          <div class="item-info">
            <div class="item-title">Local Bridge</div>
            <div class="item-sub" id="bridgeSub">Local HTTP server</div>
          </div>
        </div>
        <div class="item-mid" id="bridgeMid">127.0.0.1:8788</div>
        <div class="item-ctl">
          <button class="switch" id="swBridge" type="button" role="switch" aria-checked="false" aria-label="Toggle Local Bridge"></button>
        </div>
      </div>

      <div class="item">
        <div class="item-left">
          <div class="item-ico">
            <svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M480-80q-139-35-229.5-159.5T160-516v-244l320-120 320 120v244q0 152-90.5 276.5T480-80Zm0-84q104-33 172-132t68-220v-189l-240-90-240 90v189q0 121 68 220t172 132Z"/></svg>
          </div>
          <div class="item-info">
            <div class="item-title">Tailscale Serve</div>
            <div class="item-sub">Tailnet only (preserves /)</div>
          </div>
        </div>
        <div class="item-mid" id="serveMid">/agy</div>
        <div class="item-ctl">
          <button class="switch" id="swServe" type="button" role="switch" aria-checked="false" aria-label="Toggle Tailscale Serve"></button>
        </div>
      </div>

      <div class="item">
        <div class="item-left">
          <div class="item-ico">
            <svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm-40-82v-78q-33 0-56.5-23.5T360-320v-40L168-552q-3 18-5.5 36t-2.5 36q0 121 79.5 212T440-162Zm276-102q41-45 62.5-100.5T800-480q0-98-54.5-179T600-776v16q0 33-23.5 56.5T520-680h-80v80q0 17-11.5 28.5T400-560h-80v80h240q17 0 28.5 11.5T600-440v120h40q26 0 47 15.5t29 40.5Z"/></svg>
          </div>
          <div class="item-info">
            <div class="item-title">Tailscale Funnel</div>
            <div class="item-sub">Public HTTPS endpoint (preserves /)</div>
          </div>
        </div>
        <div class="item-mid" id="funnelMid">/agy</div>
        <div class="item-ctl">
          <button class="switch" id="swFunnel" type="button" role="switch" aria-checked="false" aria-label="Toggle Tailscale Funnel"></button>
        </div>
      </div>

      <div class="item">
        <div class="item-left">
          <div class="item-ico">
            <svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h640q33 0 56.5 23.5T880-720v480q0 33-23.5 56.5T800-160H160Zm0-80h640v-360H160v360Z"/></svg>
          </div>
          <div class="item-info">
            <div class="item-title">Gemini Web Chrome</div>
            <div class="item-sub" id="chromeSub">Background browser for gemini.google.com</div>
          </div>
        </div>
        <div class="item-mid" id="chromeMid">127.0.0.1:9333</div>
        <div class="item-ctl">
          <button class="pill-btn sm" id="chromeShowBtn" type="button">Show</button>
          <button class="pill-btn sm" id="chromeStopBtn" type="button">Stop</button>
        </div>
      </div>
    </div>
  </div>

  <div class="section">
    <div class="sec-head">
      <span>Messages<span class="sec-badge" id="msgCount">0</span></span>
      <button class="ghost-btn" id="clearBtn" type="button">Clear</button>
    </div>
    <div class="card">
      <div class="msg-box" id="msgsBox">
        <div class="empty">No remote messages yet.</div>
      </div>
    </div>
  </div>
</div>

<script>
(() => {
  let seq = 1;
  const pending = new Map();
  let lastSnap = null;
  let tokenVisible = false;

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.theme === "light" || ctx.theme === "dark") {
      document.documentElement.setAttribute("data-theme", ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      const root = document.documentElement.style;
      for (const [k, v] of Object.entries(vars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string" && v.trim()) {
          root.setProperty(k, v);
        }
      }
    }
  }

  function sendRpc(method, params) {
    const id = seq++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error("Request timed out")); }
      }, 20000);
    });
  }

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || "RPC error"));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed" && msg.params) {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === "ui/notifications/tool-result" && msg.params && msg.params.structuredContent) {
      render(msg.params.structuredContent);
    }
  });

  function setToast(txt, isErr = false) {
    const el = document.getElementById("toast");
    el.classList.toggle("err", Boolean(isErr));
    el.textContent = txt || "";
    if (txt) setTimeout(() => { if (el.textContent === txt) { el.textContent = ""; el.classList.remove("err"); } }, 2600);
  }

  function renderToken() {
    const tok = (lastSnap && lastSnap.bridge && lastSnap.bridge.token) || "";
    const valEl = document.getElementById("tokenVal");
    const btnEl = document.getElementById("toggleTokenBtn");
    if (!tok) {
      valEl.textContent = "—";
      btnEl.textContent = "Show";
      return;
    }
    valEl.textContent = tokenVisible ? tok : "•".repeat(Math.min(24, Math.max(12, tok.length)));
    btnEl.textContent = tokenVisible ? "Hide" : "Show";
  }

  async function copyText(txt, label) {
    const val = String(txt || "");
    if (!val || val === "—") { setToast("Nothing to copy", true); return false; }
    try {
      await navigator.clipboard.writeText(val);
      setToast(label || "Copied");
      return true;
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = val;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) { setToast(label || "Copied"); return true; }
    } catch {}
    try {
      const el = document.getElementById("sendUrl");
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {}
    setToast("Selected · press Ctrl+C");
    return false;
  }

  function setSwitchState(id, on) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("on", Boolean(on));
    el.setAttribute("aria-checked", on ? "true" : "false");
  }

  function render(data) {
    if (!data || !data.tailscale || !data.bridge) return;
    lastSnap = data;
    const ts = data.tailscale;
    const br = data.bridge;

    const notice = document.getElementById("tsNotice");
    notice.className = "notice " + (ts.running ? "ok" : "warn");
    const tsTextEl = document.getElementById("tsText");
    if (ts.running) {
      const host = ts.dnsName || "";
      const ip = ts.ips && ts.ips[0] ? ts.ips[0] : "";
      tsTextEl.innerHTML = 'Tailscale connected' + (host ? ' <span class="notice-meta">· ' + host.replace(/</g, "&lt;") + (ip ? ' · ' + ip.replace(/</g, "&lt;") : '') + '</span>' : '');
    } else {
      tsTextEl.textContent = ts.installed ? ("Tailscale not ready (" + ts.backendState + ")") : "Tailscale is not installed.";
    }

    document.getElementById("sendUrl").textContent = br.sendUrl || "—";
    renderToken();
    document.getElementById("bridgeMid").textContent = "127.0.0.1:" + br.port;
    document.getElementById("bridgeSub").textContent = br.running ? "Listening on localhost" : "Stopped";
    document.getElementById("serveMid").textContent = br.mountPath;
    document.getElementById("funnelMid").textContent = br.mountPath;

    const isServe = ts.mountActive && ts.mountMode === "serve";
    const isFunnel = ts.mountActive && ts.mountMode === "funnel";
    setSwitchState("swBridge", Boolean(br.running));
    setSwitchState("swServe", isServe);
    setSwitchState("swFunnel", isFunnel);

    const gm = data.gemini || {};
    const chromeRunning = Boolean(gm.running);
    const chromeVisible = Boolean(gm.visible);
    document.getElementById("chromeSub").textContent = chromeRunning
      ? (chromeVisible ? "Window visible" : "Running hidden in background")
      : "Stopped";
    const showBtn = document.getElementById("chromeShowBtn");
    const stopBtn = document.getElementById("chromeStopBtn");
    showBtn.textContent = chromeRunning && chromeVisible ? "Hide" : "Show";
    stopBtn.disabled = !chromeRunning;

    document.getElementById("activeCount").textContent = String((br.running ? 1 : 0) + (ts.mountActive ? 1 : 0) + (chromeRunning ? 1 : 0));

    const msgs = data.messages || [];
    document.getElementById("msgCount").textContent = String(msgs.length);
    const box = document.getElementById("msgsBox");
    box.innerHTML = "";
    if (!msgs.length) {
      const e = document.createElement("div");
      e.className = "empty";
      e.textContent = "No remote messages yet.";
      box.appendChild(e);
    } else {
      for (const m of msgs) {
        const d = document.createElement("div");
        d.className = "msg";
        const meta = document.createElement("div");
        meta.className = "msg-meta";
        meta.textContent = (m.source || "remote") + " · " + (m.timestamp ? m.timestamp.replace("T", " ").slice(0, 19) : "");
        const body = document.createElement("div");
        body.textContent = m.text || "";
        d.appendChild(meta);
        d.appendChild(body);
        box.appendChild(d);
      }
    }
  }

  async function callTool(name, args) {
    const res = await sendRpc("tools/call", { name, arguments: args || {} });
    if (res && res.structuredContent) render(res.structuredContent);
    if (res && res.isError) {
      const errTxt = (res.content && res.content[0] && res.content[0].text) || "Action failed";
      throw new Error(errTxt);
    }
    return res;
  }

  async function withBusy(btn, busyToast, fn) {
    if (!btn || btn.disabled || btn.getAttribute("aria-busy") === "true") return;
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    if (busyToast) setToast(busyToast);
    try {
      await fn();
    } catch (err) {
      setToast((err && err.message) || "Action failed", true);
    } finally {
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      if (lastSnap) render(lastSnap);
    }
  }

  document.getElementById("refreshBtn").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Refreshing...", async () => {
      await callTool("tailscale_status");
      setToast("Refreshed");
    })
  );
  document.getElementById("newTokenBtn").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Rotating token...", async () => {
      await callTool("tailscale_rotate_token");
      setToast("Token rotated");
    })
  );
  document.getElementById("toggleTokenBtn").addEventListener("click", () => {
    tokenVisible = !tokenVisible;
    renderToken();
  });
  document.getElementById("copyUrlBtn").addEventListener("click", async () => {
    const ok = await copyText(lastSnap && lastSnap.bridge && lastSnap.bridge.sendUrl, "Copied MCP URL");
    if (ok) {
      const lbl = document.getElementById("copyUrlLbl");
      if (lbl) {
        lbl.textContent = "Copied";
        setTimeout(() => { lbl.textContent = "Copy URL"; }, 1400);
      }
    }
  });
  document.getElementById("copyHealthBtn").addEventListener("click", () => copyText(lastSnap && lastSnap.bridge && lastSnap.bridge.healthUrl, "Copied Health URL"));
  document.getElementById("copyTokenBtn").addEventListener("click", () => copyText(lastSnap && lastSnap.bridge && lastSnap.bridge.token, "Copied Token"));
  document.getElementById("clearBtn").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Clearing...", async () => {
      await callTool("tailscale_clear_messages");
      setToast("Cleared");
    })
  );

  document.getElementById("swBridge").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Updating bridge...", async () => {
      const next = !(lastSnap && lastSnap.bridge && lastSnap.bridge.running);
      await callTool("tailscale_bridge_toggle", { enabled: next });
      setToast(next ? "Local Bridge ON" : "Local Bridge OFF");
    })
  );
  document.getElementById("swServe").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Updating Serve...", async () => {
      const on = Boolean(lastSnap && lastSnap.tailscale && lastSnap.tailscale.mountActive && lastSnap.tailscale.mountMode === "serve");
      await callTool("tailscale_expose", { mode: on ? "off" : "serve" });
      setToast(on ? "Serve OFF" : "Serve ON");
    })
  );
  document.getElementById("swFunnel").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Updating Funnel...", async () => {
      const on = Boolean(lastSnap && lastSnap.tailscale && lastSnap.tailscale.mountActive && lastSnap.tailscale.mountMode === "funnel");
      await callTool("tailscale_expose", { mode: on ? "off" : "funnel" });
      setToast(on ? "Funnel OFF" : "Funnel ON");
    })
  );
  document.getElementById("chromeShowBtn").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Updating Chrome...", async () => {
      const gm = (lastSnap && lastSnap.gemini) || {};
      const nextVis = !(gm.running && gm.visible);
      await callTool("gemini_web_launch", { visible: nextVis });
      await callTool("tailscale_status");
      setToast(nextVis ? "Chrome visible" : "Chrome hidden");
    })
  );
  document.getElementById("chromeStopBtn").addEventListener("click", (e) =>
    withBusy(e.currentTarget, "Stopping Chrome...", async () => {
      await callTool("gemini_web_close", {});
      await callTool("tailscale_status");
      setToast("Chrome stopped");
    })
  );

  (async () => {
    try {
      const initRes = await sendRpc("ui/initialize", {
        protocolVersion: "2026-01-26",
        appInfo: { name: "Tailscale Bridge", version: "1.0.0" },
        appCapabilities: {},
      });
      if (initRes && initRes.hostContext) applyHostContext(initRes.hostContext);
      window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
      await callTool("tailscale_status");
    } catch (err) {
      setToast((err && err.message) || "Failed to initialize", true);
    }
  })();
})();
</script>
</body>
</html>`;
}

const TOOLS = [
  {
    name: "open_tailscale_bridge",
    title: "Tailscale Bridge",
    description: "Open the Tailscale Bridge control panel to toggle the local bridge, view Tailscale URLs, rotate bearer tokens, and inspect incoming messages.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Tailscale Bridge", hideFloatingComposer: true },
          { type: "global", title: "Tailscale Bridge" },
        ],
      },
    },
  },
  {
    name: "tailscale_status",
    title: "Tailscale Status",
    description: "Read Tailscale status, active routes, Local Bridge state, and recent incoming messages.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { resourceUri: APP_URI } },
  },
  {
    name: "tailscale_bridge_toggle",
    title: "Toggle Local Bridge",
    description: "Start or stop the Local HTTP Bridge server on 127.0.0.1:8788.",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean", description: "true to start, false to stop" } },
      required: ["enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "tailscale_expose",
    title: "Expose Tailscale Route",
    description: "Enable tailscale serve (tailnet only), funnel (public HTTPS), or off for the dedicated sub-path (preserves /).",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["serve", "funnel", "off"] },
      },
      required: ["mode"],
      additionalProperties: false,
    },
  },
  {
    name: "tailscale_get_messages",
    title: "Get Bridge Messages",
    description: "Return recent incoming messages received through Tailscale Bridge.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "tailscale_clear_messages",
    title: "Clear Bridge Messages",
    description: "Clear the incoming message log on the Bridge.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "tailscale_rotate_token",
    title: "Rotate Bearer Token",
    description: "Generate a new Bearer token for Local Bridge.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "gemini_web_launch",
    title: "Launch Gemini Web Chrome",
    description: "Launch Chrome (hidden or visible for sign-in) pointing to gemini.google.com.",
    inputSchema: {
      type: "object",
      properties: { visible: { type: "boolean", description: "false = headless/hidden, true = visible window for sign-in" } },
      additionalProperties: false,
    },
  },
  {
    name: "gemini_web_chat",
    title: "Chat via Gemini Web",
    description: "Send a prompt through background Chrome to gemini.google.com and wait for the reply.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "gemini_web_new",
    title: "New Gemini Web Chat",
    description: "Start a new conversation on Gemini Web.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "gemini_web_close",
    title: "Close Gemini Web Chrome",
    description: "Close the background Chrome session for Gemini Web.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === "open_tailscale_bridge" || name === "tailscale_status") {
    const snap = await buildSnapshot();
    const summary = `Tailscale: ${snap.tailscale.backendState} | DNS: ${snap.tailscale.dnsName || "N/A"} | Bridge: ${snap.bridge.running ? "running" : "stopped"} | Send URL: ${snap.bridge.sendUrl}`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snap,
    };
  }

  if (name === "tailscale_bridge_toggle") {
    const enabled = Boolean(args.enabled);
    const res = enabled ? await ensureBridgeRunning() : await stopBridgeServer();
    const snap = await buildSnapshot();
    return {
      isError: !res.ok,
      content: [{ type: "text", text: res.ok ? (enabled ? `Đã bật Bridge tại ${snap.bridge.localUrl}` : "Đã tắt Bridge") : `Lỗi: ${res.error}` }],
      structuredContent: snap,
    };
  }

  if (name === "tailscale_expose") {
    const mode = String(args.mode || "off");
    if (mode !== "off") {
      await ensureBridgeRunning();
    }
    const res = await setTailscaleExpose(mode);
    const snap = await buildSnapshot();
    return {
      isError: !res.ok,
      content: [{ type: "text", text: res.ok ? `Đã đặt Tailscale (${state.mountPath}) = ${mode}. URL: ${snap.bridge.sendUrl}` : `Lỗi Tailscale: ${res.stderr || res.error || res.stdout}` }],
      structuredContent: snap,
    };
  }

  if (name === "tailscale_get_messages") {
    const msgs = state.messages.slice(-30).reverse();
    return {
      content: [{ type: "text", text: JSON.stringify(msgs, null, 2) }],
      structuredContent: await buildSnapshot(),
    };
  }

  if (name === "tailscale_clear_messages") {
    state.messages = [];
    saveState(state);
    return {
      content: [{ type: "text", text: "Đã xóa log tin nhắn." }],
      structuredContent: await buildSnapshot(),
    };
  }

  if (name === "tailscale_rotate_token") {
    state.token = crypto.randomBytes(18).toString("base64url");
    saveState(state);
    return {
      content: [{ type: "text", text: "Đã tạo Bearer token mới." }],
      structuredContent: await buildSnapshot(),
    };
  }

  if (name === "gemini_web_launch") {
    try {
      await geminiBrowser.launch({ visible: Boolean(args.visible) });
      return {
        content: [{ type: "text", text: args.visible ? "Đã hiện cửa sổ Chrome Gemini Web." : "Đã khởi động Chrome ẩn Gemini Web." }],
        structuredContent: await buildSnapshot(),
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Lỗi mở Chrome: ${err?.message || err}` }],
        structuredContent: await buildSnapshot(),
      };
    }
  }

  if (name === "gemini_web_chat") {
    try {
      const res = await geminiBrowser.sendAndWait(args.message);
      return {
        isError: !res.ok,
        content: [{ type: "text", text: res.ok ? res.reply : (res.error || "Không nhận được phản hồi.") }],
        structuredContent: await buildSnapshot(),
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Lỗi Gemini Web: ${err?.message || err}` }],
        structuredContent: await buildSnapshot(),
      };
    }
  }

  if (name === "gemini_web_new") {
    try {
      await geminiBrowser.newChat();
      return {
        content: [{ type: "text", text: "Đã mở cuộc trò chuyện mới trên Gemini Web." }],
        structuredContent: await buildSnapshot(),
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Lỗi: ${err?.message || err}` }],
        structuredContent: await buildSnapshot(),
      };
    }
  }

  if (name === "gemini_web_close") {
    await geminiBrowser.close();
    return {
      content: [{ type: "text", text: "Đã đóng Chrome Gemini Web." }],
      structuredContent: await buildSnapshot(),
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: `Tool không tồn tại: ${name}` }],
  };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

let inFlight = 0;
let stdinClosed = false;
async function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    await geminiBrowser.close().catch(() => {});
    geminiBrowser.win.quit();
    await stopBridgeServer();
    process.exitCode = 0;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (id === undefined || id === null) {
    // Notification
    return;
  }

  inFlight += 1;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "tailscale-bridge",
            version: "1.0.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: "2.0", id, result });
      return;
    }

    if (method === "resources/list") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: "Tailscale Bridge App",
              mimeType: "text/html;profile=mcp-app",
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
      return;
    }

    if (method === "resources/read") {
      if (params?.uri === APP_URI) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: APP_URI,
                mimeType: "text/html;profile=mcp-app",
                text: buildAppHtml(),
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        });
        return;
      }
      send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } });
      return;
    }

    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } });
  } finally {
    inFlight -= 1;
    maybeExit();
  }
});

// Tự bật Local Bridge trên 127.0.0.1:8788 để nút Gemini Web trên composer gọi được ngay.
// Bảo mật mặc định: KHÔNG tự bật Tailscale Funnel công khai trừ khi đặt AGY_AUTO_FUNNEL=1.
const IS_DAEMON = process.argv.includes("--daemon");
const AUTO_FUNNEL = process.env.AGY_AUTO_FUNNEL === "1";
startBridgeServer()
  .then((res) => {
    if (res && res.ok) {
      logHttp("BRIDGE", "listen", 200, `127.0.0.1:${state.port} pid=${process.pid} epoch=${BUS_EPOCH} daemon=${IS_DAEMON} autoFunnel=${AUTO_FUNNEL}`);
      if (AUTO_FUNNEL) {
        setTimeout(() => ensureTailscaleFunnelHealth().catch(() => {}), 1500).unref();
        setInterval(() => {
          if (bridgeRunning) ensureTailscaleFunnelHealth().catch(() => {});
        }, 60000).unref();
      }
    } else {
      logHttp("BRIDGE", "listen-failed", 500, `pid=${process.pid} err=${res?.error || "unknown"}`);
    }
  })
  .catch(() => {});

function isAntigravityRunning() {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile(
        "tasklist",
        ["/FI", "IMAGENAME eq Antigravity.exe", "/NH"],
        { windowsHide: true, timeout: 3000 },
        (err, stdout) => {
          if (err) {
            resolve(true);
            return;
          }
          resolve(/Antigravity\.exe/i.test(String(stdout || "")));
        }
      );
      return;
    }
    if (process.platform === "darwin") {
      execFile(
        "pgrep",
        ["-f", "Antigravity.app/Contents/"],
        { timeout: 3000 },
        (err, stdout) => {
          if (err && err.code !== 1) {
            resolve(true);
            return;
          }
          resolve(Boolean(String(stdout || "").trim()));
        }
      );
      return;
    }
    resolve(true);
  });
}

if (IS_DAEMON) {
  try { rl.close(); } catch {}
  let sawAntigravity = false;
  let missCount = 0;
  let closingChrome = false;
  const watchdog = setInterval(async () => {
    if (closingChrome) return;
    const alive = await isAntigravityRunning();
    if (alive) {
      sawAntigravity = true;
      missCount = 0;
      return;
    }
    if (!sawAntigravity) return;
    missCount += 1;
    if (missCount >= 2) {
      closingChrome = true;
      try {
        if (await geminiBrowser.cdpAlive()) {
          logHttp("WATCHDOG", "/gemini/close", 200, "Antigravity exited -> closing hidden Chrome");
          await geminiBrowser.close();
        }
      } catch (err) {
        logHttp("WATCHDOG", "/gemini/close", 500, String(err?.message || err));
      } finally {
        sawAntigravity = false;
        missCount = 0;
        closingChrome = false;
      }
    }
  }, 4000);
  watchdog.unref();
}

if (!IS_DAEMON) {
  rl.on("close", () => {
    stdinClosed = true;
    maybeExit();
  });
}

process.on("SIGINT", async () => {
  await geminiBrowser.close().catch(() => {});
  await stopBridgeServer();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await geminiBrowser.close().catch(() => {});
  await stopBridgeServer();
  process.exit(0);
});
