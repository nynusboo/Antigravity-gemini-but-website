import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  beginTurnCheckpoint,
  getActiveTurnId,
  snapshotBeforeEdit,
  getTurnDiff,
  revertCheckpoint,
  revertSingleHunk,
  keepCheckpoint,
  listCheckpoints,
  extractFileSymbols,
  findSymbolDefinitions,
  findSymbolReferences,
  renameSymbolAcrossFiles,
  buildAutoRulesSummary,
  executeBrowserAction,
} from "./agy_power.mjs";
import {
  loadPolicy,
  savePolicy,
  addCommandToAllowlist,
  checkCommandPolicy,
  checkWritePathPolicy,
  buildExecutionEnv,
  checkDomainPolicy,
  requestInteractivePrompt,
  resolveInteractivePrompt,
  cancelAllInteractivePrompts,
  listPendingPrompts,
  trackSubprocess,
  killAllActiveSubprocesses,
  execStatefulTerminal,
  getTerminalBuffer,
  resetTerminalSession,
  manageHooksAction,
  runLifecycleHooks,
  initSchedules,
  manageSchedulesAction,
  updateLiveIdeContext,
  getLiveIdeContext,
  recordDiagnosticsCache,
  getDiagnosticsCache,
} from "./agy_orchestrator.mjs";

export {
  beginTurnCheckpoint,
  getActiveTurnId,
  getTurnDiff,
  revertCheckpoint,
  revertSingleHunk,
  keepCheckpoint,
  listCheckpoints,
  buildAutoRulesSummary,
  loadPolicy,
  savePolicy,
  addCommandToAllowlist,
  resolveInteractivePrompt,
  cancelAllInteractivePrompts,
  listPendingPrompts,
  killAllActiveSubprocesses,
  getTerminalBuffer,
  runLifecycleHooks,
  initSchedules,
  updateLiveIdeContext,
  getLiveIdeContext,
  recordDiagnosticsCache,
  getDiagnosticsCache,
};

const bgTasks = new Map();

const IGNORE_DIRS = new Set([
  ".git", "node_modules", "target", ".venv", "venv", "__pycache__",
  "dist", ".next", ".backups", "chrome-profile"
]);

const DEFAULT_WORKSPACE =
  process.env.AGY_WORKSPACE_DIR ||
  (process.cwd() !== path.parse(process.cwd()).root ? process.cwd() : os.homedir());
const BRAIN_ROOT = path.join(os.homedir(), ".gemini", "antigravity", "brain");
const GEMINI_HOME = path.join(os.homedir(), ".gemini");

let _skillsCache = { ts: 0, workspaceDir: "", items: [] };

function parseSkillFrontmatter(raw, fallbackName) {
  const s = String(raw || "");
  let name = fallbackName;
  let description = "";
  const fmMatch = s.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const nameM = fm.match(/^name:\s*["']?([^\r\n"']+)["']?\s*$/m);
    if (nameM && nameM[1].trim()) name = nameM[1].trim();
    const descLineM = fm.match(/^description:\s*(.+)$/m);
    if (descLineM) {
      let val = descLineM[1].trim();
      if (val === ">" || val === "|" || val === ">-" || val === "|-") {
        const idx = fm.indexOf(descLineM[0]) + descLineM[0].length;
        const rest = fm.slice(idx).split(/\r?\n/);
        const acc = [];
        for (const l of rest) {
          if (!l.trim()) { if (acc.length) break; continue; }
          if (!/^\s+/.test(l)) break;
          acc.push(l.trim());
        }
        val = acc.join(" ");
      }
      description = val.replace(/^["']|["']$/g, "").trim();
    }
  }
  return { name, description };
}

function collectSkillFilesInDir(baseDir, scope, pluginName = "") {
  const out = [];
  if (!baseDir || !fs.existsSync(baseDir)) return out;
  let ents;
  try { ents = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return out; }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const skillDir = path.join(baseDir, ent.name);
    const skillMd = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    try {
      const raw = fs.readFileSync(skillMd, "utf8");
      const meta = parseSkillFrontmatter(raw.slice(0, 3500), ent.name);
      out.push({
        name: meta.name,
        description: meta.description,
        scope,
        plugin: pluginName || undefined,
        dir: skillDir,
        path: skillMd,
      });
    } catch {
      // ignore unreadable skill
    }
  }
  return out;
}

export function discoverInstalledSkills(pluginDir, force = false) {
  const { workspaceDir } = readRuntimeEnv(pluginDir);
  const now = Date.now();
  if (!force && _skillsCache.items.length && _skillsCache.workspaceDir === workspaceDir && now - _skillsCache.ts < 30000) {
    return _skillsCache.items;
  }
  const seen = new Set();
  const merged = [];
  const pushList = (arr) => {
    for (const sk of arr) {
      const key = sk.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(sk);
    }
  };
  // Thứ tự ưu tiên chuẩn Antigravity: workspace > user > plugins > builtin
  pushList(collectSkillFilesInDir(path.join(workspaceDir, ".agents", "skills"), "workspace"));
  pushList(collectSkillFilesInDir(path.join(workspaceDir, ".gemini", "skills"), "workspace"));
  pushList(collectSkillFilesInDir(path.join(GEMINI_HOME, "config", "skills"), "user"));

  const pluginsRoot = path.join(GEMINI_HOME, "config", "plugins");
  if (fs.existsSync(pluginsRoot)) {
    let pEnts = [];
    try { pEnts = fs.readdirSync(pluginsRoot, { withFileTypes: true }); } catch {}
    for (const pe of pEnts) {
      if (!pe.isDirectory()) continue;
      pushList(collectSkillFilesInDir(path.join(pluginsRoot, pe.name, "skills"), "plugin", pe.name));
    }
  }
  pushList(collectSkillFilesInDir(path.join(GEMINI_HOME, "antigravity", "builtin", "skills"), "builtin"));

  merged.sort((a, b) => a.name.localeCompare(b.name));
  _skillsCache = { ts: now, workspaceDir, items: merged };
  return merged;
}

export function matchRelevantSkills(pluginDir, userText, limit = 3) {
  const raw = String(userText || "").trim().toLowerCase();
  if (!raw || raw.length < 4) return [];
  const skills = discoverInstalledSkills(pluginDir);
  const tokens = raw.split(/[^a-z0-9_-]+/).filter((t) => t.length >= 3);
  const scored = [];
  for (const sk of skills) {
    const nLow = sk.name.toLowerCase();
    const dLow = (sk.description || "").toLowerCase();
    let score = 0;
    if (raw.includes(nLow) || raw.includes(nLow.replace(/-/g, " ")) || raw.includes("/" + nLow)) {
      score += 12;
    }
    const nameParts = nLow.split(/[-_]+/).filter((p) => p.length >= 4);
    for (const np of nameParts) {
      if (tokens.includes(np)) score += 4;
    }
    if (score >= 4) {
      for (const t of tokens) {
        if (t.length >= 5 && dLow.includes(t)) score += 1;
      }
      scored.push({ sk, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.sk.name.localeCompare(b.sk.name));
  return scored.slice(0, limit).map((x) => x.sk);
}

function collectActiveRules(pluginDir) {
  const { workspaceDir } = readRuntimeEnv(pluginDir);
  const candidates = [
    { scope: "workspace", path: path.join(workspaceDir, "AGENTS.md") },
    { scope: "workspace", path: path.join(workspaceDir, "GEMINI.md") },
    { scope: "global", path: path.join(GEMINI_HOME, "GEMINI.md") },
  ];
  const ruleDirs = [
    { scope: "workspace", dir: path.join(workspaceDir, ".agents", "rules") },
    { scope: "workspace", dir: path.join(workspaceDir, ".gemini", "rules") },
    { scope: "global", dir: path.join(GEMINI_HOME, "config", "rules") },
  ];
  for (const rd of ruleDirs) {
    if (!fs.existsSync(rd.dir)) continue;
    try {
      for (const ent of fs.readdirSync(rd.dir, { withFileTypes: true })) {
        if (ent.isFile() && /\.(md|txt)$/i.test(ent.name)) {
          candidates.push({ scope: rd.scope, path: path.join(rd.dir, ent.name) });
        }
      }
    } catch {}
  }
  const found = [];
  const seen = new Set();
  for (const c of candidates) {
    const norm = path.resolve(c.path).toLowerCase();
    if (seen.has(norm) || !fs.existsSync(c.path)) continue;
    seen.add(norm);
    try {
      const content = fs.readFileSync(c.path, "utf8");
      found.push({ scope: c.scope, path: c.path, content });
    } catch {}
  }
  return found;
}

function cleanUserTranscriptText(raw) {
  const s = String(raw || "");
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : s).trim();
}

const _timelineCache = new Map();

export function readAntigravityTimeline(conversationId) {
  const cid = String(conversationId || "").trim();
  if (!cid || !/^[a-f0-9-]{8,64}$/i.test(cid)) {
    return { ok: false, items: [] };
  }
  const logPath = path.join(BRAIN_ROOT, cid, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(logPath)) {
    return { ok: true, items: [] };
  }
  let mtime = 0;
  try { mtime = fs.statSync(logPath).mtimeMs; } catch {}
  const cached = _timelineCache.get(cid);
  if (cached && cached.mtime === mtime) {
    return { ok: true, items: cached.items };
  }
  const items = [];
  const raw = fs.readFileSync(logPath, "utf8");
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (!ln || !ln.includes('"USER_INPUT"')) continue;
    let obj;
    try { obj = JSON.parse(ln); } catch { continue; }
    if (obj.type !== "USER_INPUT" || !obj.created_at) continue;
    const ts = Date.parse(obj.created_at);
    if (!Number.isFinite(ts)) continue;
    const text = cleanUserTranscriptText(obj.content || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (text) items.push({ ts, text });
  }
  _timelineCache.set(cid, { mtime, items });
  return { ok: true, items };
}

export function readAntigravityTranscript(conversationId, opts = {}) {
  const cid = String(conversationId || "").trim();
  if (!cid || !/^[a-f0-9-]{8,64}$/i.test(cid)) {
    return { ok: false, turns: [], error: "conversationId không hợp lệ." };
  }
  const logPath = path.join(BRAIN_ROOT, cid, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(logPath)) {
    return { ok: false, turns: [], error: `Không tìm thấy transcript cho ${cid}.` };
  }
  const sinceStep = Number.isFinite(opts.sinceStep) ? opts.sinceStep : -1;
  const lastN = Math.max(1, Math.min(80, Number(opts.lastN) || 20));
  const maxCharsPerMsg = Math.max(200, Math.min(4000, Number(opts.maxCharsPerMsg) || 1200));

  const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
  const turns = [];
  let maxStep = sinceStep;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const step = Number(obj.step_index);
    if (Number.isFinite(step) && step > maxStep) maxStep = step;
    if (Number.isFinite(step) && step <= sinceStep) continue;

    if (obj.type === "USER_INPUT" && obj.content) {
      const txt = cleanUserTranscriptText(obj.content);
      if (txt) {
        turns.push({
          step,
          role: "User",
          text: txt.length > maxCharsPerMsg ? txt.slice(0, maxCharsPerMsg) + "…" : txt,
        });
      }
    } else if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
      const txt = obj.content.trim();
      turns.push({
        step,
        role: "Antigravity",
        text: txt.length > maxCharsPerMsg ? txt.slice(0, maxCharsPerMsg) + "…" : txt,
      });
    }
  }

  return { ok: true, conversationId: cid, maxStep, turns: turns.slice(-lastN) };
}

export function readRuntimeEnv(pluginDir) {
  const envFile = path.join(pluginDir, "runtime_env.json");
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(envFile, "utf8"));
  } catch {
    // ignore
  }
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || saved.ANTIGRAVITY_LS_ADDRESS || "";
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || saved.ANTIGRAVITY_CSRF_TOKEN || "";
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID || saved.ANTIGRAVITY_PROJECT_ID || "";
  const workspaceDir = process.env.AGY_WORKSPACE_DIR || saved.AGY_WORKSPACE_DIR || DEFAULT_WORKSPACE;
  return { lsAddress, csrfToken, projectId, workspaceDir };
}

export function persistRuntimeEnvIfPresent(pluginDir) {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) return;
  const envFile = path.join(pluginDir, "runtime_env.json");
  const next = {
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    ANTIGRAVITY_PROJECT_ID: process.env.ANTIGRAVITY_PROJECT_ID || "",
    AGY_WORKSPACE_DIR: process.env.AGY_WORKSPACE_DIR || DEFAULT_WORKSPACE,
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(envFile, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {
    // ignore
  }
}

async function callConversationService(pluginDir, method, body) {
  const { lsAddress, csrfToken } = readRuntimeEnv(pluginDir);
  if (!lsAddress || !csrfToken) {
    return { ok: false, error: "Chưa có ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN." };
  }
  try {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(15000),
    });
    const raw = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${raw.slice(0, 300)}` };
    return { ok: true, data: raw ? JSON.parse(raw) : {} };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function createEmptyConversation(pluginDir, opts = {}) {
  const env = readRuntimeEnv(pluginDir);
  const rawTitle = String(opts.title || "").replace(/\s+/g, " ").trim();
  const title = rawTitle ? rawTitle.slice(0, 56) : "Gemini Web Chat";
  const projectId = String(opts.projectId || env.projectId || "").trim();
  const body = {
    title,
    tags: ["gemini-web"],
  };
  if (projectId) body.projectId = projectId;
  const r = await callConversationService(pluginDir, "CreateConversation", body);
  if (!r.ok) return r;
  const id = r.data?.conversation?.id || "";
  if (!id) return { ok: false, error: "CreateConversation không trả về conversation.id." };
  return { ok: true, conversationId: id, title };
}

function resolveSafePath(pluginDir, inputPath) {
  const { workspaceDir } = readRuntimeEnv(pluginDir);
  const raw = String(inputPath || "").trim();
  const target = raw ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceDir, raw)) : path.resolve(workspaceDir);
  const lower = target.toLowerCase();
  const home = os.homedir().toLowerCase();
  const forbidden = [
    "c:\\windows",
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata\\microsoft",
    "/system",
    "/etc/shadow",
    "/private/etc/shadow",
    "/etc/sudoers",
    "/private/etc/sudoers",
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".gemini", "config", "config.json"),
    path.join(home, ".config", "gh", "hosts.yml"),
  ];
  for (const f of forbidden) {
    if (lower === f || lower.startsWith(f + "\\") || lower.startsWith(f + "/")) {
      throw new Error(`Bị chặn truy cập đường dẫn hệ thống/nhạy cảm: ${target}`);
    }
  }
  if (lower.includes("app.asar")) {
    throw new Error("Không được phép thao tác trực tiếp lên app.asar.");
  }
  return target;
}

function runShell(command, cwd, timeoutSec = 30, pluginDir = "") {
  const sec = Math.max(2, Math.min(180, Number(timeoutSec) || 30));
  return new Promise((resolve) => {
    const bin = process.platform === "win32" ? "powershell.exe" : "sh";
    const args = process.platform === "win32"
      ? ["-NoProfile", "-Command", command]
      : ["-lc", command];
    const execEnv = pluginDir ? buildExecutionEnv(pluginDir, cwd) : process.env;
    const child = execFile(bin, args, { cwd, env: execEnv, timeout: sec * 1000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const out = String(stdout || "");
      const errOut = String(stderr || "");
      const combined = (out + (errOut ? "\n[stderr]\n" + errOut : "")).trim();
      const clipped = combined.length > 32000 ? combined.slice(0, 8000) + "\n...[truncated]...\n" + combined.slice(-22000) : combined;
      resolve({
        ok: !err,
        exitCode: err && typeof err.code === "number" ? err.code : (err ? 1 : 0),
        output: clipped || (err ? err.message : "(no output)"),
      });
    });
    trackSubprocess(child);
  });
}

function runGit(gitArgs, cwd, timeoutSec = 15, pluginDir = "") {
  const sec = Math.max(2, Math.min(180, Number(timeoutSec) || 15));
  return new Promise((resolve) => {
    const execEnv = {
      ...(pluginDir ? buildExecutionEnv(pluginDir, cwd) : process.env),
      GIT_TERMINAL_PROMPT: "0",
    };
    const child = execFile(
      "git",
      gitArgs,
      { cwd, env: execEnv, timeout: sec * 1000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const out = String(stdout || "");
        const errOut = String(stderr || "");
        const combined = (out + (errOut ? "\n[stderr]\n" + errOut : "")).trim();
        const clipped = combined.length > 32000
          ? combined.slice(0, 8000) + "\n...[truncated]...\n" + combined.slice(-22000)
          : combined;
        resolve({
          ok: !err,
          exitCode: err && typeof err.code === "number" ? err.code : (err ? 1 : 0),
          stdout: out,
          stderr: errOut,
          output: clipped || (err ? err.message : ""),
        });
      }
    );
    trackSubprocess(child);
  });
}

function parseDiagnosticsItems(rawOutput) {
  const items = [];
  const lines = String(rawOutput || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Rust cargo --message-format=short, tsc, ruff, eslint: path:line:col: severity: msg
    let m = trimmed.match(/^(.+?):(\d+):(\d+):\s*(error|warning|note)[^:]*:\s*(.+)$/i);
    if (m) {
      items.push({ file: m[1].trim(), line: Number(m[2]), col: Number(m[3]), severity: m[4].toLowerCase(), message: m[5].trim() });
      continue;
    }
    // tsc format: path(line,col): error TS1234: msg
    m = trimmed.match(/^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+([^:]+):\s*(.+)$/i);
    if (m) {
      items.push({ file: m[1].trim(), line: Number(m[2]), col: Number(m[3]), severity: m[4].toLowerCase(), code: m[5].trim(), message: m[6].trim() });
      continue;
    }
    // node --check SyntaxError line
    m = trimmed.match(/^(SyntaxError|ReferenceError|TypeError):\s*(.+)$/);
    if (m) {
      items.push({ file: "", line: 0, col: 0, severity: "error", message: trimmed });
    }
  }
  return items.slice(0, 40);
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
}

async function runWebSearch(query, domain = "", limit = 8) {
  const qRaw = String(query || "").trim();
  const dom = String(domain || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  const fullQuery = dom ? `site:${dom} ${qRaw}` : qRaw;
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(fullQuery)}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept-Language": "vi,en-US;q=0.9,en;q=0.8",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const results = [];
  const blockRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,1200}?)(?=<a[^>]+class="[^"]*result__a|$)/gi;
  let m;
  const maxN = Math.max(1, Math.min(15, Number(limit) || 8));
  while ((m = blockRe.exec(html)) !== null && results.length < maxN) {
    let href = decodeHtmlEntities(m[1]).trim();
    const uddg = href.match(/[?&]uddg=([^&]+)/i);
    if (uddg) {
      try { href = decodeURIComponent(uddg[1]); } catch {}
    }
    if (href.startsWith("//")) href = "https:" + href;
    const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    const snipM = m[3].match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const snippet = snipM
      ? decodeHtmlEntities(snipM[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
      : "";
    if (title && /^https?:\/\//i.test(href)) {
      results.push({ title, url: href, snippet });
    }
  }
  return { query: fullQuery, count: results.length, results };
}

async function generateImageAsset(pluginDir, args, conversationId = "") {
  const prompt = String(args.prompt || "").trim();
  const customHtml = String(args.html || "").trim();
  const customSvg = String(args.svg || "").trim();
  const width = Math.max(256, Math.min(1920, Number(args.width) || 1024));
  const height = Math.max(256, Math.min(1920, Number(args.height) || 1024));
  const safeBase = String(args.imageName || "generated").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "generated";

  const cid = String(conversationId || "").trim();
  const outDir = cid && /^[a-f0-9-]{8,64}$/i.test(cid)
    ? path.join(BRAIN_ROOT, cid, "scratch")
    : path.join(pluginDir, "generated_images");
  fs.mkdirSync(outDir, { recursive: true });
  const fileName = `${safeBase}_${Date.now()}_${crypto.randomBytes(2).toString("hex")}.png`;
  const outPath = path.join(outDir, fileName);

  // 1. Nếu có GEMINI_API_KEY / GOOGLE_API_KEY và không phải render HTML/SVG cục bộ -> gọi Gemini Image API thật
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
  if (apiKey && prompt && !customHtml && !customSvg) {
    try {
      const apiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(45000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
          }),
        }
      );
      if (apiRes.ok) {
        const json = await apiRes.json();
        const parts = json?.candidates?.[0]?.content?.parts || [];
        const imgPart = parts.find((p) => p?.inlineData?.data);
        if (imgPart?.inlineData?.data) {
          fs.writeFileSync(outPath, Buffer.from(imgPart.inlineData.data, "base64"));
          return { ok: true, mode: "gemini_api", path: outPath, name: fileName, width, height };
        }
      }
    } catch {
      // Fallback sang local Chromium headless render bên dưới
    }
  }

  // 2. Render HTML/SVG hoặc thẻ trực quan chất lượng cao bằng Chromium Headless cục bộ
  const chromeCandidates = [
    process.env.AGY_CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    path.join(os.homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const chromeBin = chromeCandidates.find((p) => fs.existsSync(p));
  if (!chromeBin) {
    return { ok: false, error: "Chưa có GEMINI_API_KEY và không tìm thấy Chrome/Edge để render ảnh cục bộ." };
  }

  const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const htmlDoc = customHtml
    ? customHtml
    : customSvg
      ? `<!doctype html><html><body style="margin:0;background:#0e0e16;display:flex;align-items:center;justify-content:center;width:100vw;height:100vh;overflow:hidden;">${customSvg}</body></html>`
      : `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 20% 20%,#2e1b4d,#0f101a 68%);font-family:'Segoe UI',system-ui,sans-serif;color:#f4f4f6;">
          <div style="max-width:82%;padding:40px 44px;border-radius:24px;background:rgba(20,20,34,0.88);border:1px solid rgba(243,198,159,0.35);box-shadow:0 24px 60px rgba(0,0,0,0.55);">
            <div style="font-size:14px;letter-spacing:0.12em;text-transform:uppercase;color:#f3c69f;margin-bottom:14px;">✦ Antigravity Generated Visual</div>
            <div style="font-size:28px;font-weight:600;line-height:1.35;">${esc(prompt || safeBase)}</div>
          </div>
        </body></html>`;

  const tmpHtml = path.join(os.tmpdir(), `agy_img_${Date.now()}_${crypto.randomBytes(2).toString("hex")}.html`);
  const tmpProf = path.join(os.tmpdir(), `agy_img_prof_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`);
  fs.writeFileSync(tmpHtml, htmlDoc, "utf8");
  const fileUrl = new URL(`file://${tmpHtml.startsWith("/") ? "" : "/"}${tmpHtml.replace(/\\/g, "/")}`).href;
  const errMsg = await new Promise((resolve) => {
    execFile(
      chromeBin,
      ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", `--user-data-dir=${tmpProf}`, `--window-size=${width},${height}`, `--screenshot=${outPath}`, fileUrl],
      { timeout: 15000, windowsHide: true },
      (err, _so, se) => resolve(err ? `${err.message} ${String(se || "").slice(0, 180)}` : "")
    );
  });
  try { fs.unlinkSync(tmpHtml); } catch {}
  try { fs.rmSync(tmpProf, { recursive: true, force: true }); } catch {}
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) {
    return {
      ok: true,
      mode: customHtml || customSvg ? "headless_render" : "local_fallback_card",
      path: outPath,
      name: fileName,
      width,
      height,
    };
  }
  return { ok: false, error: `Render ảnh thất bại: ${errMsg || "file trống"}` };
}

function walkSearch(rootDir, query, maxMatches = 60) {
  const matches = [];
  const qLower = query.toLowerCase();
  const stack = [rootDir];
  let visitedFiles = 0;

  while (stack.length && matches.length < maxMatches && visitedFiles < 1500) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (matches.length >= maxMatches) break;
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name)) stack.push(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        visitedFiles += 1;
        const full = path.join(dir, ent.name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size > 1024 * 1024) continue;
        let text;
        try { text = fs.readFileSync(full, "utf8"); } catch { continue; }
        if (text.includes("\u0000")) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i].toLowerCase().includes(qLower)) {
            matches.push(`${path.relative(rootDir, full)}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            if (matches.length >= maxMatches) break;
          }
        }
      }
    }
  }
  return matches;
}

export const REMOTE_MCP_TOOLS = [
  {
    name: "send_message",
    description: "Gửi câu trả lời hiển thị trực tiếp cho người dùng trong Antigravity. Luôn gọi tool này để trả lời khi nhận yêu cầu từ Antigravity.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Nội dung câu trả lời gửi về giao diện Antigravity." },
        markdown: { type: "boolean", description: "Định dạng Markdown (mặc định true)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "batch_tools",
    description: "Gom nhiều lệnh tool (read_file, search_text, edit_file, multi_edit_file, run_command, send_message, ...) vào MỘT lần gọi MCP duy nhất để tiết kiệm hạn mức tool-call trên Gemini Web. Không hỗ trợ lồng batch_tools bên trong.",
    inputSchema: {
      type: "object",
      properties: {
        calls: {
          type: "array",
          description: "Danh sách các lệnh tool chạy tuần tự (1-12 mục).",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "Tên tool MCP nội bộ cần gọi." },
              args: { type: "object", description: "Tham số truyền cho tool đó." },
            },
            required: ["tool"],
            additionalProperties: false,
          },
        },
        stopOnError: {
          type: "boolean",
          description: "Dừng ngay khi một bước gặp lỗi (mặc định false).",
        },
      },
      required: ["calls"],
      additionalProperties: false,
    },
  },
  {
    name: "update_status",
    description: "Cập nhật dòng trạng thái ngắn đang làm gì trên thanh trạng thái của Antigravity.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Mô tả ngắn trạng thái hiện tại." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "update_plan",
    description: "Hiển thị/cập nhật bảng kế hoạch (checklist các bước) ngay trong thẻ trả lời của Antigravity giống hệt Plan của Antigravity. Dùng cho mọi tác vụ có từ 2 bước trở lên.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Danh sách toàn bộ các bước theo thứ tự (tối đa 12 bước).",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Tên ngắn gọn của bước (2-8 từ)." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
                description: "Trạng thái hiện tại của bước.",
              },
            },
            required: ["title", "status"],
            additionalProperties: false,
          },
        },
        focus: { type: "string", description: "Dòng trạng thái ngắn đang làm gì ở bên dưới bảng Plan (tùy chọn)." },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  {
    name: "agy_read_current_chat",
    description: "Đọc lịch sử tin nhắn giữa người dùng và Antigravity trong cuộc trò chuyện đang mở hiện tại (từ transcript thật của Antigravity).",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string", description: "ID cuộc trò chuyện (bỏ trống để tự lấy cuộc trò chuyện đang mở)." },
        lastN: { type: "number", description: "Số lượt tin nhắn gần nhất cần đọc (1..60, mặc định 20)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agy_create_conversation",
    description: "Tạo cuộc trò chuyện mới trong Antigravity và giao prompt cho Antigravity Agent thực thi ngay.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Nội dung yêu cầu/prompt gửi tới Antigravity." },
        title: { type: "string", description: "Tiêu đề ngắn cho cuộc trò chuyện (tùy chọn)." },
        model: { type: "string", description: "Model alias: flash, pro, flash_lite (mặc định flash)." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "agy_list_conversations",
    description: "Liệt kê các cuộc trò chuyện gần nhất trong Antigravity.",
    inputSchema: {
      type: "object",
      properties: {
        pageSize: { type: "number", description: "Số lượng tối đa (1..50, mặc định 15)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agy_get_conversation",
    description: "Đọc trạng thái (RUN_STATE_RUNNING / RUN_STATE_IDLE) và tóm tắt của 1 cuộc trò chuyện Antigravity.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string", description: "ID cuộc trò chuyện." },
      },
      required: ["conversationId"],
      additionalProperties: false,
    },
  },
  {
    name: "agy_send_message",
    description: "Gửi tin nhắn vào Antigravity Bridge Inbox và (tùy chọn) tạo cuộc trò chuyện Antigravity mới.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Nội dung tin nhắn." },
        title: { type: "string", description: "Tiêu đề (tùy chọn)." },
        createConversation: { type: "boolean", description: "true để tạo conversation Antigravity mới (mặc định true)." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "list_dir",
    description: "Liệt kê file và thư mục trong workspace trên máy cục bộ.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Đường dẫn tương đối hoặc tuyệt đối (bỏ trống = thư mục workspace mặc định)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description: "Đọc nội dung file text trong workspace trên máy cục bộ.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Đường dẫn file." },
        startLine: { type: "number", description: "Dòng bắt đầu (1-indexed, tùy chọn)." },
        endLine: { type: "number", description: "Dòng kết thúc (inclusive, tùy chọn)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description: "Tạo hoặc ghi đè file trong workspace trên máy cục bộ.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Đường dẫn file." },
        content: { type: "string", description: "Toàn bộ nội dung file." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_file",
    description: "Thay thế chính xác một đoạn văn bản trong file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Đường dẫn file." },
        target: { type: "string", description: "Đoạn text gốc cần thay thế." },
        replacement: { type: "string", description: "Đoạn text thay thế mới." },
      },
      required: ["path", "target", "replacement"],
      additionalProperties: false,
    },
  },
  {
    name: "search_text",
    description: "Tìm kiếm chuỗi văn bản trong mã nguồn workspace.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Chuỗi cần tìm." },
        path: { type: "string", description: "Thư mục gốc để tìm (mặc định workspace)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "run_command",
    description: "Chạy lệnh PowerShell/shell trong thư mục workspace trên máy cục bộ.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Câu lệnh cần thực thi." },
        cwd: { type: "string", description: "Thư mục làm việc (tùy chọn)." },
        timeoutSec: { type: "number", description: "Timeout tính bằng giây (tối đa 180, mặc định 30)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "multi_edit_file",
    description: "Áp dụng nhiều cặp thay thế {target, replacement} nguyên tử (atomic) trên cùng 1 file trong 1 lần gọi, giống edit_file(Edits) của Antigravity.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Đường dẫn file." },
        edits: {
          type: "array",
          description: "Danh sách các cặp {target, replacement}.",
          items: {
            type: "object",
            properties: {
              target: { type: "string" },
              replacement: { type: "string" },
            },
            required: ["target", "replacement"],
            additionalProperties: false,
          },
        },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    },
  },
  {
    name: "find_files",
    description: "Tìm file theo tên hoặc phần mở rộng trong toàn bộ workspace (bỏ qua node_modules, target, .git).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Chuỗi con hoặc wildcard đơn giản (*, ?) khớp tên/đường dẫn file." },
        path: { type: "string", description: "Thư mục gốc để tìm (mặc định workspace)." },
        maxResults: { type: "number", description: "Số kết quả tối đa (mặc định 80, tối đa 200)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "git_status_diff",
    description: "Xem nhanh trạng thái repo Git thời gian thực: git status, diff --stat, commit gần nhất, hoặc full diff của 1 file.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Thư mục repo (mặc định workspace)." },
        file: { type: "string", description: "Đường dẫn 1 file cụ thể nếu muốn xem full git diff (tùy chọn)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_diagnostics",
    description: "Kiểm tra lỗi cú pháp / biên dịch tức thì giống LSP (tự lưu vào cache @problems & get_ide_context): node --check cho JS/MJS, cargo check cho Rust, tsc --noEmit cho TypeScript, hoặc py_compile/ruff cho Python.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Đường dẫn file cụ thể (VD: engine/gemini_web_composer.js) hoặc bỏ trống để tự kiểm tra dự án." },
        kind: { type: "string", enum: ["auto", "node", "cargo", "tsc", "python"], description: "Loại kiểm tra (mặc định auto)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_log_tail",
    description: "Đọc nhanh N dòng cuối của file log (VD: daemon.log, http.log) mà không tải cả file lớn.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Đường dẫn file log." },
        lines: { type: "number", description: "Số dòng cuối muốn đọc (mặc định 60, tối đa 300)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "start_background_task",
    description: "Khởi chạy 1 tiến trình/lệnh chạy nền (dev server, build dài, watcher) và trả về taskId để theo dõi log hoặc dừng sau.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Câu lệnh PowerShell/shell cần chạy nền." },
        cwd: { type: "string", description: "Thư mục làm việc (tùy chọn)." },
        name: { type: "string", description: "Tên ngắn gợi nhớ (tùy chọn)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "manage_background_task",
    description: "Quản lý tiến trình nền đã mở: list (liệt kê), status (xem trạng thái + log mới nhất), send_input (gửi stdin vào tiến trình), kill (dừng tiến trình).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "status", "send_input", "kill"], description: "Hành động." },
        taskId: { type: "string", description: "ID tác vụ (bắt buộc với status, send_input và kill)." },
        input: { type: "string", description: "Chuỗi stdin cần gửi (chỉ dùng với send_input)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "list_skills",
    description: "Liệt kê hoặc tìm kiếm toàn bộ Antigravity Skills đã cài trên máy (workspace, user ~/.gemini/config/skills, plugins, builtin). Luôn gọi khi cần kiểm tra có skill chuyên biệt nào phù hợp với yêu cầu của người dùng hay không.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Từ khóa lọc theo tên hoặc mô tả skill (bỏ trống để xem danh sách)." },
        scope: { type: "string", enum: ["all", "workspace", "user", "plugin", "builtin"], description: "Phạm vi tìm (mặc định all)." },
        limit: { type: "number", description: "Số skill tối đa trả về (mặc định 40, tối đa 150)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_skill",
    description: "Đọc nội dung SKILL.md (hoặc file tham chiếu/script phụ trợ bên trong thư mục skill) của một Antigravity Skill theo đúng tên skill.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tên skill (VD: modern-web-guidance, supabase, hyperframes, plugin, theme...)." },
        file: { type: "string", description: "Đường dẫn tương đối bên trong thư mục skill (mặc định SKILL.md)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "read_rules",
    description: "Đọc các file luật dự án & toàn cục của Antigravity (AGENTS.md, GEMINI.md, .agents/rules/*.md) để tuân thủ đúng nguyên tắc và bất biến của workspace.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "manage_artifacts",
    description: "Quản lý Artifacts (báo cáo, kế hoạch, scratch) trong thư mục brain của cuộc trò chuyện Antigravity hiện tại: list, read, write.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "write"], description: "Hành động." },
        name: { type: "string", description: "Tên file tương đối trong thư mục artifact (VD: plan.md, scratch/check.txt). Bắt buộc với read/write." },
        content: { type: "string", description: "Nội dung file (bắt buộc với write)." },
        conversationId: { type: "string", description: "ID cuộc trò chuyện (mặc định lấy cuộc trò chuyện đang mở)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "code_intel",
    description: "LSP-like Symbol Navigation & Refactoring cho JS/TS/Rust/Python: symbols (liệt kê hàm/class/struct trong file), definition (tìm định nghĩa symbol toàn workspace), references (tìm mọi nơi dùng symbol), rename_symbol (đổi tên symbol toàn workspace kèm checkpoint an toàn).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["symbols", "definition", "references", "rename_symbol"], description: "Hành động." },
        path: { type: "string", description: "File (với symbols) hoặc thư mục giới hạn (tùy chọn cho definition/references/rename_symbol)." },
        symbol: { type: "string", description: "Tên symbol cần tra cứu hoặc đổi tên." },
        newName: { type: "string", description: "Tên symbol mới (chỉ dùng với rename_symbol)." },
        dryRun: { type: "boolean", description: "Với rename_symbol: true để xem trước, false để ghi thật (mặc định true)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_action",
    description: "Tự động hóa trình duyệt ẩn qua Chrome CDP để mở/kiểm thử web app (localhost hoặc https): navigate, inspect (DOM + controls + console errors), click, type, eval, screenshot (lưu PNG vào scratch), close. Chạy trên tab ẩn riêng biệt, không ảnh hưởng tab chat.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["navigate", "inspect", "click", "type", "eval", "screenshot", "close"], description: "Hành động trình duyệt." },
        url: { type: "string", description: "URL http:// hoặc https:// (với navigate)." },
        selector: { type: "string", description: "CSS selector (với click/type)." },
        text: { type: "string", description: "Nội dung cần gõ (type) hoặc chữ nút cần bấm (click)." },
        script: { type: "string", description: "Biểu thức JS cần chạy trên trang (với eval)." },
        submit: { type: "boolean", description: "Nhấn Enter sau khi type (tùy chọn)." },
        waitMs: { type: "number", description: "Thời gian chờ tải trang ms (mặc định 2200)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "list_checkpoints",
    description: "Liệt kê các mốc checkpoint tự động đã chụp trước khi sửa file ở từng lượt để xem hoặc hoàn tác (Undo).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Số checkpoint gần nhất (mặc định 15)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "revert_checkpoint",
    description: "Hoàn tác (Undo) toàn bộ file của 1 lượt (turnId) hoặc 1 file cụ thể về đúng trạng thái trước khi chỉnh sửa.",
    inputSchema: {
      type: "object",
      properties: {
        turnId: { type: "string", description: "ID checkpoint/turn cần hoàn tác." },
        filePath: { type: "string", description: "Đường dẫn 1 file cụ thể nếu chỉ muốn hoàn tác riêng file đó (bỏ trống = hoàn tác cả lượt)." },
      },
      required: ["turnId"],
      additionalProperties: false,
    },
  },
  {
    name: "ask_question",
    description: "Hiện thẻ câu hỏi trắc nghiệm tương tác ngay trong giao diện Antigravity để người dùng bấm chọn phương án (giống ask_question của Antigravity SDK) và chờ trả lời.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Câu hỏi cần làm rõ với người dùng." },
        options: {
          type: "array",
          description: "Danh sách 2-6 phương án để người dùng bấm chọn.",
          items: { type: "string" },
        },
        multiSelect: { type: "boolean", description: "Cho phép chọn nhiều phương án (mặc định false)." },
      },
      required: ["question", "options"],
      additionalProperties: false,
    },
  },
  {
    name: "request_plan_approval",
    description: "Cổng duyệt Planning Mode giống Antigravity gốc: gửi bản kế hoạch/thay đổi dự kiến ra giao diện Antigravity và tạm dừng chờ người dùng bấm Approve hoặc Reject (kèm góp ý) trước khi thực thi.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Tiêu đề bản kế hoạch." },
        summary: { type: "string", description: "Tóm tắt chi tiết các file sẽ sửa và rủi ro." },
        steps: {
          type: "array",
          description: "Danh sách các bước dự kiến.",
          items: { type: "string" },
        },
      },
      required: ["title", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "terminal_session",
    description: "Phiên terminal PowerShell bám trạng thái (giữ nguyên thư mục cwd, biến môi trường và 300 dòng log gần nhất): run (chạy lệnh), read_output (đọc log terminal live), cwd (xem thư mục hiện tại), reset (khởi động lại session).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["run", "read_output", "cwd", "reset"], description: "Hành động." },
        command: { type: "string", description: "Câu lệnh PowerShell (bắt buộc với action=run)." },
        lines: { type: "number", description: "Số dòng log muốn đọc (với read_output, mặc định 80)." },
        timeoutSec: { type: "number", description: "Timeout tính bằng giây (tối đa 180, mặc định 30)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "manage_policy",
    description: "Xem hoặc cấu hình lớp Policy/Sandbox bảo mật toàn cục hoặc theo project (.agents/policy.json): chế độ always-proceed (Turbo), request-review (duyệt lệnh trước khi chạy), proceed-in-sandbox (cô lập ghi file trong workspace + lọc biến môi trường nhạy cảm + giới hạn domain), strict (chặt chẽ), kèm commandAllowlist/commandDenylist và domainAllowlist/domainDenylist.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set"], description: "Xem hoặc cập nhật policy." },
        scope: { type: "string", enum: ["global", "project"], description: "Lưu ở mức global hoặc project (.agents/policy.json)." },
        mode: { type: "string", enum: ["always-proceed", "request-review", "proceed-in-sandbox", "strict"], description: "Chế độ duyệt lệnh / sandbox." },
        commandAllowlist: { type: "array", items: { type: "string" } },
        commandDenylist: { type: "array", items: { type: "string" } },
        domainAllowlist: { type: "array", items: { type: "string" } },
        domainDenylist: { type: "array", items: { type: "string" } },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "manage_hooks",
    description: "Quản lý Lifecycle Hooks tự động chạy theo vòng đời (pre_tool, post_tool, on_error, pre_turn, post_turn; exit code 2 trong pre_tool/pre_turn sẽ chặn thực thi): list, add, remove.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove"], description: "Hành động." },
        event: { type: "string", enum: ["pre_tool", "post_tool", "on_error", "pre_turn", "post_turn"], description: "Sự kiện kích hoạt (với add)." },
        command: { type: "string", description: "Lệnh shell thực thi khi sự kiện xảy ra (với add)." },
        toolPattern: { type: "string", description: "Tên tool hoặc wildcard (* = mọi tool)." },
        id: { type: "string", description: "ID hook cần xóa (với remove)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "manage_schedules",
    description: "Quản lý tác vụ định kỳ / hẹn giờ và trigger theo file (Scheduled Tasks & File Watchers) chạy nền bền vững: list, create (lặp intervalSec, chạy 1 lần once=true, hoặc triggerType='file_watch' với watchPath), delete.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "create", "delete"], description: "Hành động." },
        name: { type: "string", description: "Tên tác vụ." },
        triggerType: { type: "string", enum: ["interval", "once", "file_watch"], description: "Loại kích hoạt (mặc định interval)." },
        watchPath: { type: "string", description: "Đường dẫn file/thư mục theo dõi khi triggerType='file_watch'." },
        debounceMs: { type: "number", description: "Thời gian debounce ms cho file_watch (mặc định 1200)." },
        command: { type: "string", description: "Lệnh PowerShell/shell cần chạy khi kích hoạt." },
        intervalSec: { type: "number", description: "Chu kỳ lặp hoặc độ trễ tính bằng giây (tối thiểu 15s lặp, 5s chạy 1 lần)." },
        once: { type: "boolean", description: "true = chạy 1 lần rồi tắt, false = lặp định kỳ." },
        id: { type: "string", description: "ID schedule cần xóa (với delete)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "start_subagent",
    description: "Chạy song song nhiều subagent/worker độc lập (có kiểm soát độ sâu tối đa depth<=2) để phân tích mã nguồn, chạy diagnostics, tìm symbol, hoặc giao việc cho 1 hội thoại Antigravity con và tổng hợp kết quả.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "Danh sách 1-6 tác vụ chạy song song.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Tên worker (VD: Check Rust, Scan Symbols)." },
              kind: { type: "string", enum: ["research", "diagnostics", "shell", "antigravity_agent"], description: "Loại worker." },
              query: { type: "string", description: "Từ khóa/symbol (với research) hoặc prompt (với antigravity_agent)." },
              path: { type: "string", description: "File/thư mục mục tiêu (tùy chọn)." },
              command: { type: "string", description: "Lệnh shell (với kind=shell)." },
            },
            required: ["kind"],
            additionalProperties: false,
          },
        },
        depth: { type: "number", description: "Độ sâu lồng nhau hiện tại (tối đa 2)." },
      },
      required: ["tasks"],
      additionalProperties: false,
    },
  },
  {
    name: "search_web",
    description: "Tìm kiếm web trực tiếp (giống search_web của Antigravity SDK) trả về danh sách tiêu đề, URL và trích đoạn sạch.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Từ khóa cần tìm kiếm trên web." },
        domain: { type: "string", description: "Tùy chọn: ưu tiên/giới hạn trong 1 tên miền (VD: developer.mozilla.org)." },
        limit: { type: "number", description: "Số kết quả tối đa (1..15, mặc định 8)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "generate_image",
    description: "Tạo ảnh PNG (giống generate_image của Antigravity SDK) bằng Gemini Image API (nếu có GEMINI_API_KEY) hoặc render SVG/HTML mockup sắc nét bằng Chromium Headless, tự lưu vào artifacts và hiển thị trực tiếp trong thẻ trả lời.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Mô tả hình ảnh cần tạo." },
        imageName: { type: "string", description: "Tên file ngắn (không gồm đuôi .png)." },
        svg: { type: "string", description: "Tùy chọn: mã SVG để render trực tiếp ra PNG sắc nét (biểu đồ, sơ đồ, icon)." },
        html: { type: "string", description: "Tùy chọn: mã HTML/CSS hoàn chỉnh để render ra PNG." },
        width: { type: "number", description: "Chiều rộng px (256..1920, mặc định 1024)." },
        height: { type: "number", description: "Chiều cao px (256..1920, mặc định 1024)." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "get_ide_context",
    description: "Đọc trực tiếp ngữ cảnh IDE thời gian thực (live) giữa lượt: file đang mở, open tabs, đoạn code đang bôi đen, panel Problems, log terminal live và diagnostics cache mới nhất.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "revert_hunk",
    description: "Hoàn tác riêng lẻ 1 đoạn thay đổi (hunk) trong file của một checkpoint mà giữ nguyên các hunk khác.",
    inputSchema: {
      type: "object",
      properties: {
        turnId: { type: "string", description: "ID checkpoint/turn." },
        filePath: { type: "string", description: "Đường dẫn file." },
        hunkId: { type: "number", description: "Số thứ tự hunk (1-indexed)." },
      },
      required: ["turnId", "filePath", "hunkId"],
      additionalProperties: false,
    },
  },
  {
    name: "web_fetch",
    description: "Tải và đọc nội dung text/JSON từ một URL HTTP/HTTPS công khai (tài liệu, API, raw GitHub).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL bắt đầu bằng http:// hoặc https://." },
        maxChars: { type: "number", description: "Số ký tự tối đa trả về (mặc định 12000, tối đa 30000)." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_status",
    description: "Kiểm tra trạng thái Antigravity Bridge, workspace hiện tại và danh sách tin nhắn gần đây.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export async function executeRemoteTool(toolName, args, ctx) {
  const { pluginDir, state, saveState, getTailscaleInfo, emitBus } = ctx;
  const emit = typeof emitBus === "function" ? emitBus : () => {};
  const textRes = (text, isError = false) => ({
    isError,
    content: [{ type: "text", text: String(text) }],
  });

  if (toolName === "send_message") {
    const text = String(args.text || args.message || "").trim();
    if (!text) return textRes("Thiếu nội dung text.", true);
    emit("assistant", { text, markdown: args.markdown !== false });
    return textRes("ok");
  }

  if (toolName === "update_status") {
    const text = String(args.text || "").trim();
    if (text) emit("status", { text });
    return textRes("ok");
  }

  if (toolName === "update_plan") {
    const rawSteps = Array.isArray(args.steps) ? args.steps : [];
    const validStatuses = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
    const steps = rawSteps
      .slice(0, 12)
      .map((s) => ({
        title: String(s?.title || "").trim().slice(0, 160),
        status: validStatuses.has(String(s?.status || "")) ? String(s.status) : "pending",
      }))
      .filter((s) => s.title);
    const focus = String(args.focus || "").trim().slice(0, 140);
    if (steps.length) emit("plan", { steps, focus });
    if (focus) emit("status", { text: focus });
    return textRes("ok");
  }

  if (toolName === "batch_tools") {
    const rawCalls = Array.isArray(args.calls) ? args.calls : [];
    if (!rawCalls.length) {
      return textRes("Thiếu mảng calls (cần 1-12 bước).", true);
    }
    const calls = rawCalls.slice(0, 12);
    const stopOnError = Boolean(args.stopOnError);
    const parts = [];
    let failedCount = 0;

    for (let i = 0; i < calls.length; i += 1) {
      const item = calls[i] || {};
      const subTool = String(item.tool || "").trim();
      const subArgs = item.args && typeof item.args === "object" ? item.args : {};
      if (!subTool) {
        failedCount += 1;
        parts.push(`[#${i + 1} (empty) — ERR]\nThiếu tên tool.`);
        if (stopOnError) break;
        continue;
      }
      if (subTool === "batch_tools") {
        failedCount += 1;
        parts.push(`[#${i + 1} batch_tools — ERR]\nKhông hỗ trợ lồng batch_tools bên trong.`);
        if (stopOnError) break;
        continue;
      }
      try {
        const res = await executeRemoteTool(subTool, subArgs, ctx);
        const isErr = Boolean(res?.isError);
        if (isErr) failedCount += 1;
        const txt = Array.isArray(res?.content)
          ? res.content.map((c) => String(c?.text || "")).join("\n")
          : String(res || "");
        const clipped = txt.length > 3500 ? txt.slice(0, 3500) + "\n...[truncated]..." : txt;
        parts.push(`[#${i + 1} ${subTool} — ${isErr ? "ERR" : "OK"}]\n${clipped}`);
        if (isErr && stopOnError) break;
      } catch (err) {
        failedCount += 1;
        parts.push(`[#${i + 1} ${subTool} — ERR]\n${err?.message || String(err)}`);
        if (stopOnError) break;
      }
    }

    const allFailed = failedCount > 0 && failedCount === parts.length;
    return textRes(parts.join("\n\n"), allFailed);
  }

  const callId = crypto.randomUUID().slice(0, 8);
  let resolvedPath = "";
  if (args && typeof args.path === "string" && args.path.trim()) {
    try { resolvedPath = resolveSafePath(pluginDir, args.path); } catch { resolvedPath = args.path; }
  }
  emit("tool", { callId, tool: toolName, args, resolvedPath });

  const { workspaceDir: hookWsDir } = readRuntimeEnv(pluginDir);
  const finish = (text, isError = false, extra = {}) => {
    const outStr = String(text || "");
    emit("tool_done", {
      callId,
      tool: toolName,
      ok: !isError,
      resolvedPath: extra.resolvedPath || resolvedPath || "",
      added: extra.added || 0,
      removed: extra.removed || 0,
      output: outStr.length > 4000 ? outStr.slice(0, 4000) + "\n...[truncated]..." : outStr,
    });
    if (toolName !== "manage_hooks") {
      const evName = isError ? "on_error" : "post_tool";
      runLifecycleHooks(pluginDir, evName, { callId, tool: toolName, ok: !isError, output: outStr.slice(0, 800) }, hookWsDir).catch(() => {});
    }
    return textRes(outStr, isError);
  };

  if (toolName !== "manage_hooks") {
    const preHook = await runLifecycleHooks(pluginDir, "pre_tool", { callId, tool: toolName, args }, hookWsDir).catch(() => ({ blocked: false }));
    if (preHook && preHook.blocked) {
      return finish(`Bị chặn bởi pre_tool hook: ${preHook.reason}`, true);
    }
  }

  try {
    if (toolName === "agy_read_current_chat") {
      const cid = String(args.conversationId || state.activeConversationId || "").trim();
      if (!cid) {
        return finish("Chưa xác định được cuộc trò chuyện Antigravity hiện tại.", true);
      }
      const res = readAntigravityTranscript(cid, { lastN: args.lastN || 20, maxCharsPerMsg: 2000 });
      if (!res.ok) return finish(res.error, true);
      if (!res.turns.length) return finish(`Cuộc trò chuyện ${cid} chưa có tin nhắn nào.`);
      const formatted = res.turns.map((t) => `[${t.role}]: ${t.text}`).join("\n\n");
      return finish(`Conversation ${cid} (${res.turns.length} lượt gần nhất):\n\n${formatted}`);
    }

    if (toolName === "agy_create_conversation") {
      const prompt = String(args.prompt || "").trim();
      if (!prompt) return finish("Thiếu prompt.", true);
      const { projectId } = readRuntimeEnv(pluginDir);
      const body = {
        title: args.title || `Gemini Web: ${prompt.slice(0, 42)}`,
        model: args.model || "flash",
        tags: ["gemini-web-mcp"],
        prompt: [{ text: prompt }],
      };
      if (projectId) body.projectId = projectId;
      const r = await callConversationService(pluginDir, "CreateConversation", body);
      if (!r.ok) return finish(`Không tạo được conversation Antigravity: ${r.error}`, true);
      return finish(JSON.stringify(r.data, null, 2));
    }

    if (toolName === "agy_list_conversations") {
      const pageSize = Math.max(1, Math.min(50, Number(args.pageSize) || 15));
      const r = await callConversationService(pluginDir, "ListConversations", { pageSize, includeArchived: false });
      if (!r.ok) return finish(`Lỗi liệt kê conversation: ${r.error}`, true);
      const slim = (r.data?.conversations || []).map((c) => ({
        id: c.id,
        title: c.annotations?.title || c.state?.summary || "(untitled)",
        runState: c.state?.runState || "",
        updateTime: c.state?.updateTime || "",
      }));
      return finish(JSON.stringify(slim, null, 2));
    }

    if (toolName === "agy_get_conversation") {
      const id = String(args.conversationId || "").trim();
      if (!id) return finish("Thiếu conversationId.", true);
      const r = await callConversationService(pluginDir, "GetConversation", { conversationId: id });
      if (!r.ok) return finish(`Lỗi đọc conversation: ${r.error}`, true);
      return finish(JSON.stringify(r.data, null, 2));
    }

    if (toolName === "agy_send_message") {
      const message = String(args.message || "").trim();
      if (!message) return finish("Thiếu message.", true);
      let convId = null;
      let note = null;
      if (args.createConversation !== false) {
        const { projectId } = readRuntimeEnv(pluginDir);
        const body = {
          title: args.title || `Remote: ${message.slice(0, 40)}`,
          model: "flash",
          tags: ["gemini-web-mcp"],
          prompt: [{ text: message }],
        };
        if (projectId) body.projectId = projectId;
        const r = await callConversationService(pluginDir, "CreateConversation", body);
        if (r.ok) convId = r.data?.conversation?.id || null;
        else note = r.error;
      }
      const entry = {
        id: crypto.randomUUID(),
        text: message,
        source: "gemini-web-mcp",
        timestamp: new Date().toISOString(),
        forwarded: Boolean(convId),
        conversationId: convId,
        note,
      };
      state.messages.push(entry);
      if (state.messages.length > 100) state.messages.shift();
      saveState(state);
      return finish(
        convId
          ? `Đã gửi vào Antigravity (conversationId: ${convId}).`
          : `Đã lưu vào inbox Antigravity Bridge (id: ${entry.id.slice(0, 8)})${note ? " — " + note : ""}.`
      );
    }

    if (toolName === "list_dir") {
      const dir = resolveSafePath(pluginDir, args.path);
      const entries = fs.readdirSync(dir, { withFileTypes: true })
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return finish(`Path: ${dir}\n` + entries.join("\n"), false, { resolvedPath: dir });
    }

    if (toolName === "read_file") {
      const file = resolveSafePath(pluginDir, args.path);
      const raw = fs.readFileSync(file, "utf8");
      const lines = raw.split(/\r?\n/);
      const s = Math.max(1, Number(args.startLine) || 1);
      const e = Math.min(lines.length, Number(args.endLine) || Math.min(lines.length, s + 299));
      const slice = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join("\n");
      return finish(`File: ${file} (lines ${s}-${e} of ${lines.length})\n${slice.slice(0, 32000)}`, false, { resolvedPath: file });
    }

    if (toolName === "write_file") {
      const file = resolveSafePath(pluginDir, args.path);
      const wPol = checkWritePathPolicy(pluginDir, file, hookWsDir, BRAIN_ROOT);
      if (!wPol.allowed) return finish(`Bị từ chối bởi Policy: ${wPol.reason}`, true, { resolvedPath: file });
      snapshotBeforeEdit(pluginDir, file);
      const prevLines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).length : 0;
      const contentStr = String(args.content ?? "");
      const nextLines = contentStr.split(/\r?\n/).length;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contentStr, "utf8");
      return finish(`Đã ghi ${file} (${Buffer.byteLength(contentStr, "utf8")} bytes).`, false, {
        resolvedPath: file,
        added: nextLines,
        removed: prevLines,
      });
    }

    if (toolName === "edit_file") {
      const file = resolveSafePath(pluginDir, args.path);
      const wPol = checkWritePathPolicy(pluginDir, file, hookWsDir, BRAIN_ROOT);
      if (!wPol.allowed) return finish(`Bị từ chối bởi Policy: ${wPol.reason}`, true, { resolvedPath: file });
      const raw = fs.readFileSync(file, "utf8");
      const target = String(args.target ?? "");
      const replacement = String(args.replacement ?? "");
      if (!target || !raw.includes(target)) {
        return finish(`Không tìm thấy đoạn target trong ${file}.`, true, { resolvedPath: file });
      }
      snapshotBeforeEdit(pluginDir, file);
      const next = raw.split(target).join(replacement);
      fs.writeFileSync(file, next, "utf8");
      const removed = target.split(/\r?\n/).length;
      const added = replacement.split(/\r?\n/).length;
      return finish(`Đã sửa thành công ${file} (+${added} -${removed}).`, false, {
        resolvedPath: file,
        added,
        removed,
      });
    }

    if (toolName === "search_text") {
      const dir = resolveSafePath(pluginDir, args.path);
      const query = String(args.query || "").trim();
      if (!query) return finish("Thiếu query.", true);
      const found = walkSearch(dir, query, 60);
      return finish(found.length ? found.join("\n") : `Không tìm thấy "${query}" trong ${dir}.`, false, { resolvedPath: dir });
    }

    if (toolName === "run_command") {
      const cmd = String(args.command || "").trim();
      if (!cmd) return finish("Thiếu command.", true);
      const pol = checkCommandPolicy(pluginDir, cmd, hookWsDir);
      if (!pol.allowed) return finish(`Bị từ chối bởi Policy: ${pol.reason}`, true);
      if (pol.needsApproval) {
        const polCfg = loadPolicy(pluginDir, hookWsDir);
        const decision = await requestInteractivePrompt({
          kind: "command_approval",
          title: `Duyệt chạy lệnh (${pol.mode})`,
          question: "Gemini Web muốn thực thi câu lệnh sau trên máy của bạn:",
          detail: cmd,
          options: ["Approve", "Always Allow", "Reject"],
        }, emit, polCfg.approvalTimeoutSec);
        if (!decision.ok || !decision.approved) {
          return finish(`Lệnh bị từ chối hoặc hết hạn duyệt: ${decision.note || decision.error || "Rejected"}`, true);
        }
        if (decision.alwaysAllow || /always\s*allow/i.test(String(decision.selected || ""))) {
          addCommandToAllowlist(pluginDir, cmd, hookWsDir);
        }
      }
      const cwd = resolveSafePath(pluginDir, args.cwd);
      const res = await runShell(cmd, cwd, args.timeoutSec, pluginDir);
      return finish(`$ ${cmd}\n${res.output}`, !res.ok, { resolvedPath: cwd });
    }

    if (toolName === "multi_edit_file") {
      const file = resolveSafePath(pluginDir, args.path);
      const wPol = checkWritePathPolicy(pluginDir, file, hookWsDir, BRAIN_ROOT);
      if (!wPol.allowed) return finish(`Bị từ chối bởi Policy: ${wPol.reason}`, true, { resolvedPath: file });
      const edits = Array.isArray(args.edits) ? args.edits : [];
      if (!edits.length) return finish("Danh sách edits trống.", true, { resolvedPath: file });
      let next = fs.readFileSync(file, "utf8");
      for (let i = 0; i < edits.length; i += 1) {
        const t = String(edits[i]?.target ?? "");
        if (!t || !next.includes(t)) {
          return finish(`Không tìm thấy target ở edit #${i + 1} trong ${file}. Không có thay đổi nào được áp dụng.`, true, { resolvedPath: file });
        }
      }
      let added = 0;
      let removed = 0;
      for (const ed of edits) {
        const t = String(ed.target);
        const r = String(ed.replacement ?? "");
        next = next.split(t).join(r);
        removed += t.split(/\r?\n/).length;
        added += r.split(/\r?\n/).length;
      }
      snapshotBeforeEdit(pluginDir, file);
      fs.writeFileSync(file, next, "utf8");
      return finish(`Đã áp dụng ${edits.length} chỉnh sửa vào ${file} (+${added} -${removed}).`, false, {
        resolvedPath: file,
        added,
        removed,
      });
    }

    if (toolName === "find_files") {
      const rootDir = resolveSafePath(pluginDir, args.path);
      const maxRes = Math.max(1, Math.min(200, Number(args.maxResults) || 80));
      const pat = String(args.pattern || "").trim();
      const re = pat
        ? new RegExp(pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, "."), "i")
        : null;
      const found = [];
      const stack = [rootDir];
      let visited = 0;
      while (stack.length && found.length < maxRes && visited < 4000) {
        const dir = stack.pop();
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const ent of ents) {
          if (found.length >= maxRes) break;
          if (ent.isDirectory()) {
            if (!IGNORE_DIRS.has(ent.name)) stack.push(path.join(dir, ent.name));
          } else if (ent.isFile()) {
            visited += 1;
            const rel = path.relative(rootDir, path.join(dir, ent.name)).replace(/\\/g, "/");
            if (!re || re.test(rel) || re.test(ent.name)) found.push(rel);
          }
        }
      }
      return finish(found.length ? found.join("\n") : `Không tìm thấy file khớp "${pat}" trong ${rootDir}.`, false, { resolvedPath: rootDir });
    }

    if (toolName === "git_status_diff") {
      const cwd = resolveSafePath(pluginDir, args.cwd);
      const fileArg = String(args.file || "").trim();
      if (fileArg) {
        const diffRes = await runGit(["--no-pager", "diff", "--", fileArg], cwd, 15, pluginDir);
        return finish(diffRes.output || "(không có thay đổi)", !diffRes.ok, { resolvedPath: cwd });
      }
      const stRes = await runGit(["--no-pager", "status", "--short"], cwd, 15, pluginDir);
      if (!stRes.ok) {
        return finish(stRes.output || "Không thể đọc trạng thái git.", true, { resolvedPath: cwd });
      }
      const [diffStatRes, logRes] = await Promise.all([
        runGit(["--no-pager", "diff", "--stat"], cwd, 15, pluginDir),
        runGit(["--no-pager", "log", "-n", "5", "--oneline"], cwd, 15, pluginDir),
      ]);
      const sections = [
        stRes.stdout.trim() || "(working tree clean)",
        "---DIFF-STAT---",
        diffStatRes.ok ? (diffStatRes.stdout.trim() || "(không có thay đổi unstaged)") : diffStatRes.output,
        "---RECENT-COMMITS---",
        logRes.ok ? (logRes.stdout.trim() || "(chưa có commit)") : "(chưa có commit)",
      ];
      return finish(sections.join("\n"), false, { resolvedPath: cwd });
    }

    if (toolName === "get_diagnostics") {
      const { workspaceDir } = readRuntimeEnv(pluginDir);
      const kind = String(args.kind || "auto").toLowerCase();
      const targetRaw = String(args.target || "").trim();
      const finalizeDiag = (t, k, r, resolved) => {
        const items = parseDiagnosticsItems(r.output);
        recordDiagnosticsCache({ target: t, kind: k, ok: r.ok, rawOutput: r.output, items });
        const summary = r.ok
          ? `OK (${k}): ${t} không có lỗi.`
          : `${r.output}${items.length ? `\n\n[Structured Diagnostics: ${items.length} mục đã cập nhật vào @problems]` : ""}`;
        return finish(summary, !r.ok, { resolvedPath: resolved });
      };
      if (targetRaw && (kind === "auto" || kind === "node") && /\.(m?js|cjs)$/i.test(targetRaw)) {
        const file = resolveSafePath(pluginDir, targetRaw);
        const r = await runShell(`node --check "${file}"`, path.dirname(file), 15, pluginDir);
        return finalizeDiag(file, "node", r, file);
      }
      if (targetRaw && (kind === "auto" || kind === "python") && /\.py$/i.test(targetRaw)) {
        const file = resolveSafePath(pluginDir, targetRaw);
        const r = await runShell(`python -m py_compile "${file}"`, path.dirname(file), 20, pluginDir);
        return finalizeDiag(file, "python", r, file);
      }
      const cwd = targetRaw ? path.dirname(resolveSafePath(pluginDir, targetRaw)) : workspaceDir;
      if (kind === "cargo" || (kind === "auto" && fs.existsSync(path.join(cwd, "Cargo.toml")))) {
        const r = await runShell("cargo check --message-format=short", cwd, 55, pluginDir);
        return finalizeDiag(cwd, "cargo", r, cwd);
      }
      if (kind === "tsc" || (kind === "auto" && fs.existsSync(path.join(cwd, "tsconfig.json")))) {
        const r = await runShell("npx tsc --noEmit", cwd, 45, pluginDir);
        return finalizeDiag(cwd, "tsc", r, cwd);
      }
      if (kind === "python") {
        const r = await runShell("ruff check .", cwd, 30, pluginDir);
        return finalizeDiag(cwd, "python", r, cwd);
      }
      return finish("Không xác định được trình kiểm tra (chỉ định file .js/.mjs/.py hoặc kind: node/cargo/tsc/python).", true);
    }

    if (toolName === "read_log_tail") {
      const file = resolveSafePath(pluginDir, args.path);
      const n = Math.max(1, Math.min(300, Number(args.lines) || 60));
      const raw = fs.readFileSync(file, "utf8");
      const allLines = raw.split(/\r?\n/);
      const tail = allLines.slice(-n).join("\n");
      return finish(`Tail ${Math.min(n, allLines.length)}/${allLines.length} lines of ${file}:\n${tail}`, false, { resolvedPath: file });
    }

    if (toolName === "start_background_task") {
      const cmd = String(args.command || "").trim();
      if (!cmd) return finish("Thiếu command.", true);
      const cwd = resolveSafePath(pluginDir, args.cwd);
      const taskId = "bg_" + crypto.randomUUID().slice(0, 8);
      const bin = process.platform === "win32" ? "powershell.exe" : "sh";
      const spawnArgs = process.platform === "win32" ? ["-NoProfile", "-Command", cmd] : ["-lc", cmd];
      const child = spawn(bin, spawnArgs, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const rec = {
        id: taskId,
        name: String(args.name || cmd.slice(0, 40)),
        command: cmd,
        cwd,
        pid: child.pid || 0,
        status: "running",
        exitCode: null,
        startedAt: new Date().toISOString(),
        logs: [],
        child,
      };
      const pushLog = (chunk) => {
        const lines = String(chunk || "").split(/\r?\n/).filter(Boolean);
        for (const l of lines) {
          rec.logs.push(l);
          if (rec.logs.length > 500) rec.logs.shift();
        }
      };
      child.stdout?.on("data", pushLog);
      child.stderr?.on("data", pushLog);
      child.on("exit", (code) => {
        rec.status = "exited";
        rec.exitCode = code;
      });
      child.on("error", (err) => {
        rec.status = "error";
        pushLog(err?.message || String(err));
      });
      bgTasks.set(taskId, rec);
      return finish(JSON.stringify({ ok: true, taskId, pid: rec.pid, name: rec.name, status: rec.status }, null, 2), false, { resolvedPath: cwd });
    }

    if (toolName === "manage_background_task") {
      const act = String(args.action || "list");
      if (act === "list") {
        const list = Array.from(bgTasks.values()).map((t) => ({
          taskId: t.id, name: t.name, pid: t.pid, status: t.status, exitCode: t.exitCode, startedAt: t.startedAt, logLines: t.logs.length,
        }));
        return finish(JSON.stringify(list, null, 2));
      }
      const tid = String(args.taskId || "").trim();
      const rec = bgTasks.get(tid);
      if (!rec) return finish(`Không tìm thấy taskId: ${tid}`, true);
      if (act === "status") {
        return finish(JSON.stringify({
          taskId: rec.id, name: rec.name, pid: rec.pid, status: rec.status, exitCode: rec.exitCode, recentLogs: rec.logs.slice(-40),
        }, null, 2));
      }
      if (act === "send_input") {
        let inp = String(args.input ?? "");
        if (!rec.child?.stdin || rec.child.stdin.destroyed) {
          return finish(`Tiến trình ${tid} không nhận stdin.`, true);
        }
        if (args.appendNewline !== false && !inp.endsWith("\n")) inp += "\n";
        rec.child.stdin.write(inp);
        return finish(`Đã gửi ${inp.length} ký tự vào stdin của ${tid}.`);
      }
      if (act === "kill") {
        try { rec.child.kill(); } catch {}
        rec.status = "killed";
        return finish(`Đã dừng task ${tid} (pid=${rec.pid}).`);
      }
      return finish(`Action không hợp lệ: ${act}`, true);
    }

    if (toolName === "list_skills") {
      const all = discoverInstalledSkills(pluginDir);
      const scope = String(args.scope || "all").toLowerCase();
      const q = String(args.query || "").trim().toLowerCase();
      const limit = Math.max(1, Math.min(150, Number(args.limit) || 40));
      let filtered = scope === "all" ? all : all.filter((s) => s.scope === scope);
      if (q) {
        const terms = q.split(/\s+/).filter(Boolean);
        filtered = filtered.filter((s) => {
          const hay = `${s.name} ${s.description || ""} ${s.plugin || ""}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        });
      }
      const slim = filtered.slice(0, limit).map((s) => ({
        name: s.name,
        scope: s.scope,
        plugin: s.plugin,
        description: (s.description || "").slice(0, 220),
        path: s.path,
      }));
      return finish(
        `Tìm thấy ${filtered.length}/${all.length} Antigravity skill(s) (hiển thị ${slim.length}):\n` +
        slim.map((s) => `- ${s.name} [${s.scope}${s.plugin ? ":" + s.plugin : ""}]: ${s.description}`).join("\n")
      );
    }

    if (toolName === "read_skill") {
      const targetName = String(args.name || "").trim().toLowerCase();
      if (!targetName) return finish("Thiếu tên skill (name).", true);
      const all = discoverInstalledSkills(pluginDir);
      const sk = all.find((s) => s.name.toLowerCase() === targetName)
        || all.find((s) => s.name.toLowerCase().includes(targetName));
      if (!sk) return finish(`Không tìm thấy skill "${args.name}". Hãy gọi list_skills để xem danh sách.`, true);
      const relFile = String(args.file || "SKILL.md").trim().replace(/^[/\\]+/, "");
      const absFile = path.resolve(sk.dir, relFile);
      const normDir = path.resolve(sk.dir) + path.sep;
      if (absFile !== path.resolve(sk.dir) && !absFile.startsWith(normDir)) {
        return finish(`Đường dẫn ngoài thư mục skill bị chặn: ${relFile}`, true);
      }
      if (!fs.existsSync(absFile)) {
        return finish(`Không tìm thấy file "${relFile}" trong skill ${sk.name} (${sk.dir}).`, true, { resolvedPath: sk.path });
      }
      const raw = fs.readFileSync(absFile, "utf8");
      const clipped = raw.length > 36000 ? raw.slice(0, 36000) + "\n...[truncated]..." : raw;
      return finish(`Skill: ${sk.name} (${sk.scope})\nFile: ${absFile}\n\n${clipped}`, false, { resolvedPath: absFile });
    }

    if (toolName === "read_rules") {
      const rules = collectActiveRules(pluginDir);
      if (!rules.length) return finish("Không tìm thấy file luật nào (AGENTS.md / GEMINI.md / .agents/rules).");
      const body = rules.map((r) => `=== [${r.scope}] ${r.path} ===\n${r.content.slice(0, 12000)}`).join("\n\n");
      return finish(body.slice(0, 36000), false, { resolvedPath: rules[0].path });
    }

    if (toolName === "manage_artifacts") {
      const act = String(args.action || "list");
      const cid = String(args.conversationId || state.activeConversationId || "").trim();
      if (!cid || !/^[a-f0-9-]{8,64}$/i.test(cid)) {
        return finish("Chưa có conversationId hợp lệ để truy cập thư mục artifacts.", true);
      }
      const artDir = path.join(BRAIN_ROOT, cid);
      if (act === "list") {
        if (!fs.existsSync(artDir)) return finish(`Thư mục artifact trống (${artDir}).`, false, { resolvedPath: artDir });
        const entries = fs.readdirSync(artDir, { withFileTypes: true })
          .filter((e) => !e.name.startsWith("."))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return finish(`Artifacts (${artDir}):\n${entries.join("\n") || "(trống)"}`, false, { resolvedPath: artDir });
      }
      const rel = String(args.name || "").trim().replace(/^[/\\]+/, "");
      if (!rel || rel.includes("..")) return finish("Tên artifact không hợp lệ.", true);
      const abs = path.resolve(artDir, rel);
      if (!abs.startsWith(path.resolve(artDir) + path.sep)) return finish("Đường dẫn ngoài thư mục artifact.", true);
      if (act === "read") {
        if (!fs.existsSync(abs)) return finish(`Không tìm thấy artifact: ${abs}`, true);
        const txt = fs.readFileSync(abs, "utf8");
        return finish(`Artifact: ${abs}\n\n${txt.slice(0, 32000)}`, false, { resolvedPath: abs });
      }
      if (act === "write") {
        const content = String(args.content ?? "");
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        return finish(`Đã ghi artifact: ${abs} (${Buffer.byteLength(content, "utf8")} bytes).`, false, { resolvedPath: abs });
      }
      return finish(`Action không hợp lệ: ${act}`, true);
    }

    if (toolName === "code_intel") {
      const act = String(args.action || "").toLowerCase();
      if (act === "symbols") {
        const file = resolveSafePath(pluginDir, args.path);
        const syms = extractFileSymbols(file);
        const text = syms.length
          ? syms.map((s) => `L${s.line} [${s.kind}] ${s.name} — ${s.signature}`).join("\n")
          : `Không tìm thấy symbol nào trong ${file}.`;
        return finish(`Symbols in ${file} (${syms.length}):\n${text}`, false, { resolvedPath: file });
      }
      if (act === "definition") {
        const rootDir = resolveSafePath(pluginDir, args.path);
        const sym = String(args.symbol || "").trim();
        if (!sym) return finish("Thiếu symbol.", true);
        const defs = findSymbolDefinitions(rootDir, sym, 30);
        const text = defs.length
          ? defs.map((d) => `${d.file}:${d.line}: ${d.text}`).join("\n")
          : `Không tìm thấy định nghĩa cho "${sym}".`;
        return finish(text, false, { resolvedPath: defs[0]?.absPath || rootDir });
      }
      if (act === "references") {
        const rootDir = resolveSafePath(pluginDir, args.path);
        const sym = String(args.symbol || "").trim();
        if (!sym) return finish("Thiếu symbol.", true);
        const refs = findSymbolReferences(rootDir, sym, 100);
        const text = refs.length
          ? refs.map((r) => `${r.file}:${r.line}: ${r.text}`).join("\n")
          : `Không tìm thấy tham chiếu cho "${sym}".`;
        return finish(`References to "${sym}" (${refs.length}):\n${text}`, false, { resolvedPath: refs[0]?.absPath || rootDir });
      }
      if (act === "rename_symbol") {
        const rootDir = resolveSafePath(pluginDir, args.path);
        const dryRun = args.dryRun !== false;
        const r = renameSymbolAcrossFiles(pluginDir, rootDir, args.symbol, args.newName, dryRun);
        if (!r.ok) return finish(r.error, true);
        return finish(JSON.stringify(r, null, 2), false, { resolvedPath: r.files[0]?.file || rootDir });
      }
      return finish(`Action code_intel không hợp lệ: ${act}`, true);
    }

    if (toolName === "browser_action") {
      if (String(args.action || "").toLowerCase() === "navigate" && args.url) {
        const dPol = checkDomainPolicy(pluginDir, args.url, hookWsDir);
        if (!dPol.allowed) return finish(`Bị chặn bởi Policy domain: ${dPol.reason}`, true);
      }
      const res = await executeBrowserAction(args, {
        pluginDir,
        geminiBrowser: ctx.geminiBrowser,
        conversationId: state.activeConversationId || "",
      });
      if (res.ok && String(args.action || "").toLowerCase() === "screenshot" && res.resolvedPath) {
        emit("image", { path: res.resolvedPath, name: path.basename(res.resolvedPath), caption: "Browser Screenshot" });
      }
      return finish(res.text, !res.ok, { resolvedPath: res.resolvedPath || "" });
    }

    if (toolName === "ask_question") {
      const q = String(args.question || "").trim();
      const opts = Array.isArray(args.options) ? args.options.filter(Boolean) : [];
      if (!q || !opts.length) return finish("Thiếu question hoặc options.", true);
      const polCfg = loadPolicy(pluginDir);
      const res = await requestInteractivePrompt({
        kind: "question",
        title: "Gemini Web cần bạn chọn",
        question: q,
        options: opts,
        multiSelect: Boolean(args.multiSelect),
      }, emit, polCfg.approvalTimeoutSec);
      return finish(JSON.stringify(res, null, 2), !res.ok);
    }

    if (toolName === "request_plan_approval") {
      const title = String(args.title || "Kế hoạch thực thi").trim();
      const summary = String(args.summary || "").trim();
      const steps = Array.isArray(args.steps) ? args.steps.map((s, i) => `${i + 1}. ${s}`).join("\n") : "";
      const detail = [summary, steps].filter(Boolean).join("\n\n");
      const polCfg = loadPolicy(pluginDir);
      const res = await requestInteractivePrompt({
        kind: "plan_approval",
        title,
        question: "Bạn có duyệt kế hoạch này để Gemini Web tiến hành thực thi không?",
        detail,
        options: ["Approve & Proceed", "Reject"],
      }, emit, polCfg.approvalTimeoutSec);
      return finish(JSON.stringify(res, null, 2), !res.ok || !res.approved);
    }

    if (toolName === "terminal_session") {
      const act = String(args.action || "read_output").toLowerCase();
      const { workspaceDir } = readRuntimeEnv(pluginDir);
      if (act === "read_output" || act === "cwd") {
        const buf = getTerminalBuffer(args.lines || 80);
        return finish(act === "cwd" ? (buf.cwd || workspaceDir) : JSON.stringify(buf, null, 2));
      }
      if (act === "reset") {
        return finish(JSON.stringify(resetTerminalSession()));
      }
      if (act === "run") {
        const cmd = String(args.command || "").trim();
        if (!cmd) return finish("Thiếu command.", true);
        const pol = checkCommandPolicy(pluginDir, cmd, workspaceDir);
        if (!pol.allowed) return finish(`Bị từ chối bởi Policy: ${pol.reason}`, true);
        if (pol.needsApproval) {
          const polCfg = loadPolicy(pluginDir, workspaceDir);
          const decision = await requestInteractivePrompt({
            kind: "command_approval",
            title: `Duyệt lệnh terminal (${pol.mode})`,
            question: "Gemini Web muốn chạy lệnh sau trong phiên terminal:",
            detail: cmd,
            options: ["Approve", "Always Allow", "Reject"],
          }, emit, polCfg.approvalTimeoutSec);
          if (!decision.ok || !decision.approved) {
            return finish(`Lệnh bị từ chối: ${decision.note || decision.error || "Rejected"}`, true);
          }
          if (decision.alwaysAllow || /always\s*allow/i.test(String(decision.selected || ""))) {
            addCommandToAllowlist(pluginDir, cmd, workspaceDir);
          }
        }
        const r = await execStatefulTerminal(cmd, workspaceDir, args.timeoutSec || 30);
        return finish(`[cwd: ${r.cwd}]\n$ ${cmd}\n${r.output}`, !r.ok, { resolvedPath: r.cwd });
      }
      return finish(`Action terminal_session không hợp lệ: ${act}`, true);
    }

    if (toolName === "manage_policy") {
      const act = String(args.action || "get").toLowerCase();
      if (act === "get") return finish(JSON.stringify(loadPolicy(pluginDir, hookWsDir), null, 2));
      if (act === "set") return finish(JSON.stringify(savePolicy(pluginDir, args, hookWsDir), null, 2));
      return finish(`Action không hợp lệ: ${act}`, true);
    }

    if (toolName === "manage_hooks") {
      const r = manageHooksAction(pluginDir, args);
      return finish(JSON.stringify(r, null, 2), !r.ok);
    }

    if (toolName === "manage_schedules") {
      const { workspaceDir } = readRuntimeEnv(pluginDir);
      const r = manageSchedulesAction(pluginDir, args, workspaceDir, emit);
      return finish(JSON.stringify(r, null, 2), !r.ok);
    }

    if (toolName === "start_subagent") {
      const depth = Number(args.depth) || 0;
      if (depth >= 2) return finish("Đã chạm giới hạn độ sâu subagent (maxDepth = 2).", true);
      const tasks = Array.isArray(args.tasks) ? args.tasks.slice(0, 6) : [];
      if (!tasks.length) return finish("Danh sách tasks trống.", true);
      const { workspaceDir, projectId } = readRuntimeEnv(pluginDir);
      const settled = await Promise.all(tasks.map(async (tk, idx) => {
        const label = String(tk.name || `worker-${idx + 1}`);
        const kind = String(tk.kind || "research");
        try {
          if (kind === "research") {
            const root = resolveSafePath(pluginDir, tk.path);
            const q = String(tk.query || "").trim();
            const defs = q ? findSymbolDefinitions(root, q, 15) : [];
            const hits = q ? walkSearch(root, q, 25) : [];
            return { name: label, kind, ok: true, definitions: defs, matches: hits.slice(0, 20) };
          }
          if (kind === "diagnostics") {
            const target = String(tk.path || "").trim();
            if (target && /\.(m?js|cjs)$/i.test(target)) {
              const f = resolveSafePath(pluginDir, target);
              const r = await runShell(`node --check "${f}"`, path.dirname(f), 20);
              return { name: label, kind, ok: r.ok, output: r.output };
            }
            const cwd = target ? path.dirname(resolveSafePath(pluginDir, target)) : workspaceDir;
            const r = await runShell(fs.existsSync(path.join(cwd, "Cargo.toml")) ? "cargo check --message-format=short" : "git status --short", cwd, 60);
            return { name: label, kind, ok: r.ok, output: r.output };
          }
          if (kind === "shell") {
            const cmd = String(tk.command || "").trim();
            if (!cmd) return { name: label, kind, ok: false, error: "Thiếu command." };
            const pol = checkCommandPolicy(pluginDir, cmd);
            if (!pol.allowed || pol.needsApproval) {
              return { name: label, kind, ok: false, error: pol.reason || "Cần duyệt policy." };
            }
            const cwd = resolveSafePath(pluginDir, tk.path);
            const r = await runShell(cmd, cwd, 45);
            return { name: label, kind, ok: r.ok, output: r.output.slice(0, 3000) };
          }
          if (kind === "antigravity_agent") {
            const prompt = String(tk.query || "").trim();
            if (!prompt) return { name: label, kind, ok: false, error: "Thiếu query/prompt." };
            const body = { title: `Subagent: ${label}`, model: "flash", tags: ["gemini-web-subagent"], prompt: [{ text: prompt }] };
            if (projectId) body.projectId = projectId;
            const created = await callConversationService(pluginDir, "CreateConversation", body);
            if (!created.ok) return { name: label, kind, ok: false, error: created.error };
            return { name: label, kind, ok: true, conversationId: created.data?.conversation?.id || "", status: "dispatched" };
          }
          return { name: label, kind, ok: false, error: `Loại worker không hỗ trợ: ${kind}` };
        } catch (err) {
          return { name: label, kind, ok: false, error: err?.message || String(err) };
        }
      }));
      return finish(JSON.stringify({ ok: true, depth: depth + 1, results: settled }, null, 2));
    }

    if (toolName === "list_checkpoints") {
      const list = listCheckpoints(pluginDir, args.limit || 15);
      return finish(JSON.stringify(list, null, 2));
    }

    if (toolName === "revert_checkpoint") {
      const turnId = String(args.turnId || "").trim();
      if (!turnId) return finish("Thiếu turnId.", true);
      const filePath = args.filePath ? resolveSafePath(pluginDir, args.filePath) : "";
      const res = revertCheckpoint(pluginDir, turnId, filePath);
      return finish(JSON.stringify(res, null, 2), !res.ok, { resolvedPath: filePath });
    }

    if (toolName === "search_web") {
      const query = String(args.query || "").trim();
      if (!query) return finish("Thiếu query.", true);
      const dPol = checkDomainPolicy(pluginDir, "https://html.duckduckgo.com", hookWsDir);
      if (!dPol.allowed) return finish(`Bị chặn bởi Policy domain: ${dPol.reason}`, true);
      const res = await runWebSearch(query, args.domain || "", args.limit || 8);
      if (!res.results.length) {
        return finish(`Không tìm thấy kết quả web cho "${res.query}".`);
      }
      const text = res.results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
        .join("\n\n");
      return finish(`Web Search (${res.count} kết quả cho "${res.query}"):\n\n${text}`);
    }

    if (toolName === "generate_image") {
      const r = await generateImageAsset(pluginDir, args, state.activeConversationId || "");
      if (!r.ok) return finish(r.error, true);
      emit("image", {
        path: r.path,
        name: r.name,
        caption: String(args.prompt || r.name).slice(0, 140),
        mode: r.mode,
      });
      return finish(
        `Đã tạo ảnh PNG (${r.mode}, ${r.width}x${r.height}) lưu tại: ${r.path}`,
        false,
        { resolvedPath: r.path }
      );
    }

    if (toolName === "get_ide_context") {
      const live = getLiveIdeContext();
      return finish(JSON.stringify({
        ok: true,
        workspaceDir: hookWsDir,
        activeConversationId: state.activeConversationId || "",
        ...live,
      }, null, 2), false, { resolvedPath: live.activeFile || hookWsDir });
    }

    if (toolName === "revert_hunk") {
      const turnId = String(args.turnId || "").trim();
      const filePath = args.filePath ? resolveSafePath(pluginDir, args.filePath) : "";
      const res = revertSingleHunk(pluginDir, turnId, filePath, args.hunkId);
      return finish(JSON.stringify(res, null, 2), !res.ok, { resolvedPath: filePath });
    }

    if (toolName === "web_fetch") {
      const targetUrl = String(args.url || "").trim();
      if (!/^https?:\/\//i.test(targetUrl)) return finish("URL phải bắt đầu bằng http:// hoặc https://.", true);
      const dPol = checkDomainPolicy(pluginDir, targetUrl, hookWsDir);
      if (!dPol.allowed) return finish(`Bị chặn bởi Policy domain: ${dPol.reason}`, true);
      const maxChars = Math.max(500, Math.min(30000, Number(args.maxChars) || 12000));
      const res = await fetch(targetUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "Antigravity-MCP-Bridge/1.0" } });
      const raw = await res.text();
      const clean = raw
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
      return finish(`HTTP ${res.status} ${targetUrl}\n\n${clean.slice(0, maxChars)}`, !res.ok);
    }

    if (toolName === "antigravity_status") {
      const ts = await getTailscaleInfo();
      const env = readRuntimeEnv(pluginDir);
      return finish(JSON.stringify({
        ok: true,
        service: "antigravity-mcp-bridge",
        workspaceDir: env.workspaceDir,
        antigravityLsConnected: Boolean(env.lsAddress && env.csrfToken),
        tailscale: ts.backendState,
        dnsName: ts.dnsName,
        messagesCount: state.messages.length,
        recentMessages: state.messages.slice(-5).reverse(),
      }, null, 2));
    }

    return finish(`Tool không tồn tại: ${toolName}`, true);
  } catch (err) {
    return finish(`Lỗi thực thi ${toolName}: ${err?.message || err}`, true);
  }
}
