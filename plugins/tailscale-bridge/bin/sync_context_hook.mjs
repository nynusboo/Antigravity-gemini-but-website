import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "..");
const CHAT_HISTORY_PATH = path.join(PLUGIN_DIR, "chat_history.json");
const SYNC_STATE_PATH = path.join(PLUGIN_DIR, "hook_sync_state.json");
const RUNTIME_ENV_PATH = path.join(PLUGIN_DIR, "runtime_env.json");

function writeJsonStdout(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function maybeRefreshRuntimeEnv() {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) return;
  try {
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(RUNTIME_ENV_PATH, "utf8")); } catch {}
    if (cur.ANTIGRAVITY_LS_ADDRESS === lsAddress && cur.ANTIGRAVITY_CSRF_TOKEN === csrfToken) return;
    const next = {
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      ANTIGRAVITY_PROJECT_ID: process.env.ANTIGRAVITY_PROJECT_ID || cur.ANTIGRAVITY_PROJECT_ID || "",
      AGY_WORKSPACE_DIR:
        process.env.AGY_WORKSPACE_DIR ||
        cur.AGY_WORKSPACE_DIR ||
        (process.cwd() !== path.parse(process.cwd()).root ? process.cwd() : os.homedir()),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${RUNTIME_ENV_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, RUNTIME_ENV_PATH);
  } catch {
    // non-fatal
  }
}

function loadJson(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function saveJsonAtomic(filePath, obj) {
  try {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // non-fatal
  }
}

function clipText(str, maxLen) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "…";
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    writeJsonStdout({});
    return;
  }

  let input = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    writeJsonStdout({});
    return;
  }

  // Chỉ đồng bộ ở lần gọi model đầu tiên của mỗi lượt người dùng (tránh lặp lại ở các vòng tool call)
  const invocationNum = Number(input.invocationNum || 0);
  if (invocationNum !== 0) {
    writeJsonStdout({});
    return;
  }

  maybeRefreshRuntimeEnv();

  const convId = String(input.conversationId || "").trim();
  if (!convId || !/^[a-f0-9-]{8,64}$/i.test(convId)) {
    writeJsonStdout({});
    return;
  }

  const history = loadJson(CHAT_HISTORY_PATH, {});
  const turns = Array.isArray(history[convId]) ? history[convId] : [];
  if (!turns.length) {
    writeJsonStdout({});
    return;
  }

  const syncState = loadJson(SYNC_STATE_PATH, { byConv: {} });
  if (!syncState.byConv || typeof syncState.byConv !== "object") syncState.byConv = {};
  const lastSyncedId = Number(syncState.byConv[convId] || 0);

  const unsynced = turns.filter((t) => {
    if (!t || t.pending) return false;
    const tid = Number(t.id || 0);
    if (!Number.isFinite(tid) || tid <= lastSyncedId) return false;
    const hasUser = Boolean(String(t.user || "").trim());
    const hasReply = Boolean(String(t.reply || "").trim() && t.reply !== "(Đã dừng)");
    const hasErr = Boolean(String(t.error || "").trim());
    return hasUser && (hasReply || hasErr);
  });

  if (!unsynced.length) {
    writeJsonStdout({});
    return;
  }

  const recent = unsynced.slice(-10);
  const blocks = [];
  let totalChars = 0;
  let maxId = lastSyncedId;

  for (let i = 0; i < recent.length; i += 1) {
    const t = recent[i];
    const tid = Number(t.id || 0);
    if (tid > maxId) maxId = tid;
    const userTxt = clipText(t.user, 600);
    const replyTxt = t.reply && t.reply !== "(Đã dừng)"
      ? clipText(t.reply, 1800)
      : (t.error ? `[Lỗi Gemini Web]: ${clipText(t.error, 300)}` : "(Không có phản hồi)");
    const editedFiles = Array.isArray(t.tools)
      ? Array.from(new Set(
          t.tools
            .filter((tk) => tk && (tk.tool === "edit_file" || tk.tool === "multi_edit_file" || tk.tool === "write_file") && tk.resolvedPath)
            .map((tk) => String(tk.resolvedPath))
        ))
      : [];
    const lines = [
      `--- Lượt Gemini Website #${i + 1} ---`,
      `[Người dùng]: ${userTxt}`,
      `[Gemini Website]: ${replyTxt}`,
    ];
    if (editedFiles.length) {
      lines.push(`[Tệp Gemini Website đã sửa]: ${editedFiles.join(", ")}`);
    }
    const piece = lines.join("\n");
    if (totalChars + piece.length > 7500 && blocks.length > 0) break;
    blocks.push(piece);
    totalChars += piece.length;
  }

  // Ghi nhớ mốc đã đồng bộ cho toàn bộ lượt hiện có trong cuộc trò chuyện này
  for (const t of unsynced) {
    const tid = Number(t.id || 0);
    if (tid > maxId) maxId = tid;
  }
  syncState.byConv[convId] = maxId;
  // Giữ tối đa 80 hội thoại gần nhất trong state
  const keys = Object.keys(syncState.byConv);
  if (keys.length > 80) {
    for (const k of keys.slice(0, keys.length - 80)) delete syncState.byConv[k];
  }
  saveJsonAtomic(SYNC_STATE_PATH, syncState);

  const systemMessage =
    `[Đồng bộ lịch sử Gemini Website trong cùng cuộc trò chuyện (${convId.slice(0, 8)})]\n` +
    `Trước câu hỏi hiện tại của người dùng, họ đã trao đổi trực tiếp với Gemini Website ngay trong cuộc trò chuyện này. ` +
    `Hãy coi các lượt dưới đây là một phần liền mạch của lịch sử hội thoại hiện tại khi trả lời:\n\n` +
    blocks.join("\n\n");

  writeJsonStdout({
    injectSteps: [
      {
        systemMessage: {
          systemMessage,
        },
      },
    ],
    terminationBehavior: "",
  });
}

main();
