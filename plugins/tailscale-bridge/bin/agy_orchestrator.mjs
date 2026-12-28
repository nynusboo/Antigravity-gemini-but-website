import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";

// =========================================================================
// 1. Execution Policy & Sandbox Guard (always-proceed | request-review | strict | proceed-in-sandbox)
// =========================================================================
const VALID_POLICY_MODES = ["always-proceed", "request-review", "strict", "proceed-in-sandbox"];
const DEFAULT_POLICY = {
  mode: "always-proceed", // always-proceed | request-review | strict | proceed-in-sandbox
  commandAllowlist: [
    "git status",
    "git diff",
    "git log",
    "git branch",
    "node --check",
    "cargo check",
    "cargo test",
    "npm test",
  ],
  commandDenylist: [
    "\\breg\\s+(add|delete)\\b",
    "\\bformat\\s+[a-z]:",
    "\\brm\\s+-rf\\s+/",
    "\\bRemove-Item\\b.*C:\\\\Windows",
    "\\bRemove-Item\\b.*Program Files",
    "app\\.asar",
    "\\bshutdown\\b",
    "\\bStop-Computer\\b",
    "\\bdiskpart\\b",
  ],
  domainDenylist: [],
  domainAllowlist: [],
  approvalTimeoutSec: 90,
};

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function loadPolicy(pluginDir, workspaceDir = "") {
  const globalRaw = readJsonSafe(path.join(pluginDir, "policy.json")) || {};
  const projectFile = workspaceDir ? path.join(workspaceDir, ".agents", "policy.json") : "";
  const projectRaw = projectFile ? (readJsonSafe(projectFile) || {}) : {};
  const mode = VALID_POLICY_MODES.includes(projectRaw.mode)
    ? projectRaw.mode
    : (VALID_POLICY_MODES.includes(globalRaw.mode) ? globalRaw.mode : DEFAULT_POLICY.mode);
  const mergeArr = (base, g, p) => {
    const gArr = Array.isArray(g) ? g : base;
    const pArr = Array.isArray(p) ? p : [];
    return Array.from(new Set([...gArr, ...pArr].map((x) => String(x || "").trim()).filter(Boolean)));
  };
  return {
    mode,
    projectOverrideActive: Boolean(projectFile && fs.existsSync(projectFile)),
    commandAllowlist: mergeArr(DEFAULT_POLICY.commandAllowlist, globalRaw.commandAllowlist, projectRaw.commandAllowlist),
    commandDenylist: mergeArr(DEFAULT_POLICY.commandDenylist, globalRaw.commandDenylist, projectRaw.commandDenylist),
    domainDenylist: mergeArr([], globalRaw.domainDenylist, projectRaw.domainDenylist),
    domainAllowlist: mergeArr([], globalRaw.domainAllowlist, projectRaw.domainAllowlist),
    approvalTimeoutSec: Math.max(
      15,
      Math.min(300, Number(projectRaw.approvalTimeoutSec ?? globalRaw.approvalTimeoutSec) || DEFAULT_POLICY.approvalTimeoutSec)
    ),
  };
}

export function savePolicy(pluginDir, partial, workspaceDir = "") {
  const cur = loadPolicy(pluginDir, workspaceDir);
  const next = {
    mode: VALID_POLICY_MODES.includes(partial?.mode) ? partial.mode : cur.mode,
    commandAllowlist: Array.isArray(partial?.commandAllowlist) ? partial.commandAllowlist.map(String) : cur.commandAllowlist,
    commandDenylist: Array.isArray(partial?.commandDenylist) ? partial.commandDenylist.map(String) : cur.commandDenylist,
    domainDenylist: Array.isArray(partial?.domainDenylist) ? partial.domainDenylist.map(String) : cur.domainDenylist,
    domainAllowlist: Array.isArray(partial?.domainAllowlist) ? partial.domainAllowlist.map(String) : cur.domainAllowlist,
    approvalTimeoutSec: partial?.approvalTimeoutSec != null
      ? Math.max(15, Math.min(300, Number(partial.approvalTimeoutSec) || 90))
      : cur.approvalTimeoutSec,
  };
  const file = partial?.scope === "project" && workspaceDir
    ? path.join(workspaceDir, ".agents", "policy.json")
    : path.join(pluginDir, "policy.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return loadPolicy(pluginDir, workspaceDir);
}

export function addCommandToAllowlist(pluginDir, commandOrPrefix, workspaceDir = "") {
  const raw = String(commandOrPrefix || "").trim();
  if (!raw) return null;
  const tokens = raw.split(/\s+/).filter(Boolean);
  const prefix = tokens.slice(0, Math.min(2, tokens.length)).join(" ");
  if (!prefix) return null;
  const cur = loadPolicy(pluginDir, workspaceDir);
  if (!cur.commandAllowlist.includes(prefix)) {
    return savePolicy(pluginDir, { commandAllowlist: [...cur.commandAllowlist, prefix] }, workspaceDir);
  }
  return cur;
}

function matchesAllowlist(cmd, allowlist) {
  const trimmed = String(cmd || "").trim();
  const low = trimmed.toLowerCase();
  for (const entry of allowlist || []) {
    const clean = String(entry || "").trim();
    if (!clean) continue;
    const cl = clean.toLowerCase();
    if (low === cl || low.startsWith(cl + " ") || low.startsWith(cl + "\t")) return true;
  }
  return false;
}

export function checkCommandPolicy(pluginDir, command, workspaceDir = "") {
  const pol = loadPolicy(pluginDir, workspaceDir);
  const cmd = String(command || "");
  for (const pat of pol.commandDenylist) {
    try {
      if (new RegExp(pat, "i").test(cmd)) {
        return { allowed: false, needsApproval: false, mode: pol.mode, reason: `Bị chặn bởi commandDenylist (${pat}).` };
      }
    } catch {
      if (cmd.toLowerCase().includes(pat.toLowerCase())) {
        return { allowed: false, needsApproval: false, mode: pol.mode, reason: `Bị chặn bởi commandDenylist (${pat}).` };
      }
    }
  }
  if (pol.mode === "proceed-in-sandbox") {
    const netOrEscalate = /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-Process|ssh|scp|netsh|schtasks)\b/i;
    if (netOrEscalate.test(cmd)) {
      return {
        allowed: true,
        needsApproval: true,
        sandboxed: true,
        mode: pol.mode,
        reason: "Chế độ proceed-in-sandbox chặn lệnh mạng/leo thang đặc quyền trừ khi bạn duyệt.",
      };
    }
    return { allowed: true, needsApproval: false, sandboxed: true, mode: pol.mode };
  }
  if (pol.mode === "strict") {
    return { allowed: true, needsApproval: true, mode: pol.mode, reason: "Policy đang ở chế độ strict — cần người dùng duyệt lệnh." };
  }
  if (pol.mode === "request-review") {
    const readOnlySafe = /^(git\s+(status|diff|log|branch)|node\s+--check|cargo\s+check|dir|ls|Get-ChildItem|Get-Content|Select-String)\b/i.test(cmd.trim());
    if (!readOnlySafe && !matchesAllowlist(cmd, pol.commandAllowlist)) {
      return { allowed: true, needsApproval: true, mode: pol.mode, reason: "Policy request-review — cần duyệt lệnh thay đổi trạng thái." };
    }
  }
  return { allowed: true, needsApproval: false, mode: pol.mode };
}

export function checkWritePathPolicy(pluginDir, absPath, workspaceDir = "", brainRoot = "") {
  const pol = loadPolicy(pluginDir, workspaceDir);
  if (pol.mode !== "proceed-in-sandbox") return { allowed: true, mode: pol.mode };
  const target = path.resolve(absPath).toLowerCase();
  const roots = [workspaceDir, brainRoot]
    .filter(Boolean)
    .map((r) => path.resolve(r).toLowerCase());
  const inside = roots.some((r) => target === r || target.startsWith(r + path.sep));
  if (!inside) {
    return {
      allowed: false,
      mode: pol.mode,
      reason: `Chế độ proceed-in-sandbox chỉ cho phép ghi file bên trong workspace (${workspaceDir}).`,
    };
  }
  return { allowed: true, mode: pol.mode };
}

export function buildExecutionEnv(pluginDir, workspaceDir = "") {
  const pol = loadPolicy(pluginDir, workspaceDir);
  if (pol.mode !== "proceed-in-sandbox") return { ...process.env };
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(TOKEN|SECRET|API_KEY|PASSWORD|CREDENTIAL|AUTH|COOKIE|PRIVATE)/i.test(k)) continue;
    clean[k] = v;
  }
  clean.AGY_SANDBOX = "1";
  return clean;
}

export function checkDomainPolicy(pluginDir, rawUrl, workspaceDir = "") {
  const pol = loadPolicy(pluginDir, workspaceDir);
  let host = "";
  try { host = new URL(rawUrl).hostname.toLowerCase(); } catch { return { allowed: false, reason: "URL không hợp lệ." }; }
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return { allowed: true };
  for (const d of pol.domainDenylist) {
    const clean = String(d || "").trim().toLowerCase();
    if (clean && (host === clean || host.endsWith("." + clean))) {
      return { allowed: false, reason: `Domain "${host}" nằm trong domainDenylist.` };
    }
  }
  if (pol.domainAllowlist.length) {
    const ok = pol.domainAllowlist.some((d) => {
      const clean = String(d || "").trim().toLowerCase();
      return clean && (host === clean || host.endsWith("." + clean));
    });
    if (!ok) return { allowed: false, reason: `Domain "${host}" không nằm trong domainAllowlist.` };
  } else if (pol.mode === "proceed-in-sandbox") {
    return { allowed: false, reason: `Chế độ proceed-in-sandbox chặn domain ngoài "${host}" khi chưa thêm vào domainAllowlist.` };
  }
  return { allowed: true };
}

// =========================================================================
// 2. Interactive Prompt Broker (ask_question + request_plan_approval + policy gate)
// =========================================================================
const pendingPrompts = new Map();

export function requestInteractivePrompt(payload, emitBus, timeoutSec = 90) {
  const promptId = "prm_" + crypto.randomUUID().slice(0, 8);
  const entry = {
    promptId,
    kind: payload.kind || "question", // question | plan_approval | command_approval
    title: String(payload.title || "").slice(0, 180),
    question: String(payload.question || "").slice(0, 1200),
    detail: String(payload.detail || "").slice(0, 2500),
    options: Array.isArray(payload.options) ? payload.options.slice(0, 8).map((o) => String(o).slice(0, 140)) : [],
    multiSelect: Boolean(payload.multiSelect),
    createdAt: Date.now(),
  };

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPrompts.delete(promptId);
      resolve({ ok: false, timedOut: true, promptId, error: `Hết thời gian chờ người dùng phản hồi (${timeoutSec}s).` });
    }, Math.max(10, timeoutSec) * 1000);

    pendingPrompts.set(promptId, { entry, resolve, timer });
    if (typeof emitBus === "function") {
      emitBus("interactive_prompt", entry);
    }
  });
}

export function resolveInteractivePrompt(promptId, response) {
  const item = pendingPrompts.get(String(promptId || ""));
  if (!item) return { ok: false, error: `Không tìm thấy prompt đang chờ: ${promptId}` };
  clearTimeout(item.timer);
  pendingPrompts.delete(String(promptId));
  item.resolve({ ok: true, promptId, ...response });
  return { ok: true, promptId };
}

export function cancelAllInteractivePrompts(reason = "Người dùng đã bấm dừng.") {
  let count = 0;
  for (const [id, item] of pendingPrompts.entries()) {
    clearTimeout(item.timer);
    item.resolve({ ok: false, cancelled: true, promptId: id, error: reason });
    pendingPrompts.delete(id);
    count += 1;
  }
  return count;
}

export function listPendingPrompts() {
  return Array.from(pendingPrompts.values()).map((v) => v.entry);
}

// =========================================================================
// 3. Stateful Persistent Terminal Session + Active Subprocess Cancellation
// =========================================================================
const activeSubprocesses = new Set();

export function trackSubprocess(child) {
  if (!child) return;
  activeSubprocesses.add(child);
  const cleanup = () => activeSubprocesses.delete(child);
  child.on("exit", cleanup);
  child.on("error", cleanup);
}

export function killAllActiveSubprocesses() {
  let killed = 0;
  for (const child of Array.from(activeSubprocesses)) {
    try {
      if (process.platform === "win32" && child.pid) {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
      } else if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGTERM"); } catch {}
      }
      child.kill("SIGTERM");
      killed += 1;
    } catch {}
    activeSubprocesses.delete(child);
  }
  return killed;
}

let termProc = null;
let termCwd = "";
let termLines = [];
let termQueue = Promise.resolve();
let termListeners = new Set();

function pushTermLine(line) {
  const s = String(line || "").replace(/\r$/, "");
  if (!s) return;
  termLines.push(s);
  if (termLines.length > 300) termLines.shift();
}

function ensureTermProc(initialCwd) {
  if (termProc && !termProc.killed && termProc.exitCode === null) return termProc;
  termCwd = initialCwd || process.cwd();
  const bin = process.platform === "win32" ? "powershell.exe" : "sh";
  const args = process.platform === "win32" ? ["-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"] : [];
  termProc = spawn(bin, args, { cwd: termCwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let outBuf = "";
  const handleChunk = (chunk) => {
    outBuf += String(chunk || "");
    const parts = outBuf.split(/\r?\n/);
    outBuf = parts.pop() || "";
    for (const line of parts) {
      let consumed = false;
      for (const fn of termListeners) {
        if (fn(line) === true) consumed = true;
      }
      if (!consumed) pushTermLine(line);
    }
  };
  termProc.stdout.on("data", handleChunk);
  termProc.stderr.on("data", handleChunk);
  termProc.on("exit", () => {
    termProc = null;
  });
  return termProc;
}

export function execStatefulTerminal(command, initialCwd, timeoutSec = 30) {
  const sec = Math.max(2, Math.min(180, Number(timeoutSec) || 30));
  const task = termQueue.then(() => new Promise((resolve) => {
    const proc = ensureTermProc(initialCwd);
    const marker = `__AGY_TERM_DONE_${crypto.randomBytes(6).toString("hex")}__`;
    const captured = [];
    let resolved = false;
    let newCwd = termCwd;

    const done = (ok, extraErr = "") => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      termListeners.delete(onLine);
      if (extraErr) captured.push(extraErr);
      const out = captured.join("\n").trim();
      resolve({
        ok,
        cwd: newCwd,
        output: out.length > 24000 ? out.slice(0, 8000) + "\n...[truncated]...\n" + out.slice(-14000) : (out || "(no output)"),
      });
    };

    const onLine = (line) => {
      if (line.startsWith(marker + "|")) {
        const rest = line.slice(marker.length + 1);
        const sep = rest.indexOf("|");
        const codeStr = sep >= 0 ? rest.slice(0, sep) : rest;
        if (sep >= 0) {
          const p = rest.slice(sep + 1).trim();
          if (p) { newCwd = p; termCwd = p; }
        }
        done(codeStr === "0" || codeStr === "True" || codeStr === "");
        return true;
      }
      captured.push(line);
      pushTermLine(line);
      return true;
    };

    termListeners.add(onLine);
    const timer = setTimeout(() => {
      done(false, `[Timeout sau ${sec}s]`);
    }, sec * 1000);

    pushTermLine(`$ ${command}`);
    const script = process.platform === "win32"
      ? `$ErrorActionPreference='Continue'; $global:LASTEXITCODE=0; ${command}; $__ok=$?; $__ec=if ($global:LASTEXITCODE -ne $null) { $global:LASTEXITCODE } elseif ($__ok) { 0 } else { 1 }; Write-Output "${marker}|$__ec|$((Get-Location).Path)"\n`
      : `${command}; __ec=$?; echo "${marker}|$__ec|$(pwd)"\n`;
    try {
      proc.stdin.write(script);
    } catch (err) {
      done(false, err?.message || "Ghi stdin thất bại.");
    }
  }));
  termQueue = task.catch(() => {});
  return task;
}

export function getTerminalBuffer(lastLines = 80) {
  const n = Math.max(1, Math.min(300, Number(lastLines) || 80));
  return {
    active: Boolean(termProc && !termProc.killed && termProc.exitCode === null),
    cwd: termCwd || "",
    lines: termLines.slice(-n),
  };
}

export function resetTerminalSession() {
  if (termProc) {
    try { termProc.kill(); } catch {}
    termProc = null;
  }
  termLines = [];
  return { ok: true, message: "Đã khởi động lại phiên terminal bám trạng thái." };
}

// =========================================================================
// 4. Lifecycle Hooks Engine (pre_tool | post_tool | on_error | pre_turn | post_turn)
// =========================================================================
const VALID_HOOK_EVENTS = new Set(["pre_tool", "post_tool", "on_error", "pre_turn", "post_turn"]);

export function loadHooks(pluginDir, workspaceDir = "") {
  const globalArr = readJsonSafe(path.join(pluginDir, "hooks.json"));
  const projArr = workspaceDir ? readJsonSafe(path.join(workspaceDir, ".agents", "hooks.json")) : null;
  const g = Array.isArray(globalArr) ? globalArr : [];
  const p = Array.isArray(projArr) ? projArr.map((x) => ({ ...x, scope: "project" })) : [];
  return [...g, ...p];
}

export function saveHooks(pluginDir, hooks) {
  const file = path.join(pluginDir, "hooks.json");
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(hooks, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return hooks;
}

export function manageHooksAction(pluginDir, args) {
  const act = String(args.action || "list").toLowerCase();
  const hooks = loadHooks(pluginDir);
  if (act === "list") return { ok: true, hooks };
  if (act === "add") {
    const ev = String(args.event || "").trim();
    const cmd = String(args.command || "").trim();
    if (!VALID_HOOK_EVENTS.has(ev)) return { ok: false, error: `Event không hợp lệ (${Array.from(VALID_HOOK_EVENTS).join(", ")}).` };
    if (!cmd) return { ok: false, error: "Thiếu command cho hook." };
    const item = {
      id: "hk_" + crypto.randomUUID().slice(0, 6),
      event: ev,
      command: cmd,
      toolPattern: String(args.toolPattern || "*").trim() || "*",
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    hooks.push(item);
    saveHooks(pluginDir, hooks);
    return { ok: true, added: item, total: hooks.length };
  }
  if (act === "remove") {
    const id = String(args.id || "").trim();
    const next = hooks.filter((h) => h.id !== id);
    if (next.length === hooks.length) return { ok: false, error: `Không tìm thấy hook id=${id}` };
    saveHooks(pluginDir, next);
    return { ok: true, removed: id, total: next.length };
  }
  return { ok: false, error: `Action không hợp lệ: ${act}` };
}

export async function runLifecycleHooks(pluginDir, eventName, payload = {}, workspaceDir = "") {
  const hooks = loadHooks(pluginDir, workspaceDir).filter((h) => h && h.enabled !== false && h.event === eventName);
  if (!hooks.length) return { blocked: false, reason: "", results: [] };
  const results = [];
  let blocked = false;
  let blockReason = "";
  const toolName = String(payload.tool || "");
  for (const hk of hooks) {
    const pat = String(hk.toolPattern || "*");
    if (pat !== "*" && toolName) {
      const re = new RegExp("^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
      if (!re.test(toolName)) continue;
    }
    const bin = process.platform === "win32" ? "powershell.exe" : "sh";
    const args = process.platform === "win32" ? ["-NoProfile", "-Command", hk.command] : ["-lc", hk.command];
    const r = await new Promise((resolve) => {
      execFile(
        bin,
        args,
        {
          cwd: workspaceDir || pluginDir,
          timeout: 8000,
          windowsHide: true,
          env: {
            ...process.env,
            AGY_HOOK_EVENT: eventName,
            AGY_HOOK_TOOL: toolName,
            AGY_HOOK_PAYLOAD: JSON.stringify(payload).slice(0, 4000),
          },
        },
        (err, stdout, stderr) => {
          const exitCode = err && typeof err.code === "number" ? err.code : (err ? 1 : 0);
          resolve({
            id: hk.id,
            ok: !err,
            exitCode,
            output: String(stdout || stderr || (err ? err.message : "")).trim().slice(0, 400),
          });
        }
      );
    });
    results.push(r);
    // Chuẩn hook chặn thực thi (exit code 2 trong pre_tool / pre_turn)
    if ((eventName === "pre_tool" || eventName === "pre_turn") && r.exitCode === 2) {
      blocked = true;
      blockReason = r.output || `Hook ${hk.id} đã chặn ${eventName} (${toolName || "turn"}).`;
      break;
    }
  }
  return { blocked, reason: blockReason, results };
}

// =========================================================================
// 5. Scheduled Tasks & File Watch Triggers Engine (persisted in schedules.json)
// =========================================================================
const scheduleTimers = new Map();
const scheduleWatchers = new Map();

function loadSchedulesFile(pluginDir) {
  const file = path.join(pluginDir, "schedules.json");
  try {
    const arr = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveSchedulesFile(pluginDir, list) {
  const file = path.join(pluginDir, "schedules.json");
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function disarmSchedule(id) {
  if (scheduleTimers.has(id)) {
    clearInterval(scheduleTimers.get(id));
    clearTimeout(scheduleTimers.get(id));
    scheduleTimers.delete(id);
  }
  if (scheduleWatchers.has(id)) {
    const w = scheduleWatchers.get(id);
    if (w.debounce) clearTimeout(w.debounce);
    try { w.watcher.close(); } catch {}
    scheduleWatchers.delete(id);
  }
}

function armScheduleTimer(pluginDir, item, workspaceDir, emitBus) {
  disarmSchedule(item.id);
  if (!item.enabled) return;

  const trigger = (changedFile = "") => {
    const pol = checkCommandPolicy(pluginDir, item.command, workspaceDir);
    if (!pol.allowed) return;
    const bin = process.platform === "win32" ? "powershell.exe" : "sh";
    const args = process.platform === "win32" ? ["-NoProfile", "-Command", item.command] : ["-lc", item.command];
    const env = { ...buildExecutionEnv(pluginDir, workspaceDir) };
    if (changedFile) env.AGY_CHANGED_FILE = changedFile;
    execFile(bin, args, { cwd: workspaceDir || pluginDir, timeout: 25000, windowsHide: true, env }, (err, stdout, stderr) => {
      const list = loadSchedulesFile(pluginDir);
      const found = list.find((s) => s.id === item.id);
      if (found) {
        found.lastRunAt = new Date().toISOString();
        found.lastOk = !err;
        found.lastOutput = String(stdout || stderr || (err ? err.message : "(ok)")).trim().slice(0, 500);
        if (changedFile) found.lastChangedFile = changedFile;
        found.runCount = (found.runCount || 0) + 1;
        if (found.once) found.enabled = false;
        saveSchedulesFile(pluginDir, list);
      }
      if (typeof emitBus === "function") {
        emitBus("status", { text: `Trigger "${item.name}" chạy ${err ? "lỗi" : "xong"}${changedFile ? ` (${changedFile})` : ""}` });
      }
    });
  };

  if (item.triggerType === "file_watch" && item.watchPath) {
    const absWatch = path.isAbsolute(item.watchPath)
      ? item.watchPath
      : path.resolve(workspaceDir || pluginDir, item.watchPath);
    if (!fs.existsSync(absWatch)) return;
    try {
      const debounceMs = Math.max(300, Math.min(30000, Number(item.debounceMs) || 1200));
      const stateRef = { watcher: null, debounce: null };
      stateRef.watcher = fs.watch(absWatch, { recursive: false }, (_ev, fname) => {
        if (stateRef.debounce) clearTimeout(stateRef.debounce);
        stateRef.debounce = setTimeout(() => {
          trigger(String(fname || path.basename(absWatch)));
        }, debounceMs);
      });
      stateRef.watcher.on("error", () => disarmSchedule(item.id));
      scheduleWatchers.set(item.id, stateRef);
    } catch {
      // ignore invalid watch path
    }
    return;
  }

  if (item.once) {
    const delayMs = Math.max(5000, (Number(item.intervalSec) || 60) * 1000);
    const t = setTimeout(() => {
      scheduleTimers.delete(item.id);
      trigger();
    }, delayMs);
    scheduleTimers.set(item.id, t);
  } else {
    const ivMs = Math.max(15000, (Number(item.intervalSec) || 300) * 1000);
    const t = setInterval(trigger, ivMs);
    scheduleTimers.set(item.id, t);
  }
}

export function initSchedules(pluginDir, workspaceDir, emitBus) {
  const list = loadSchedulesFile(pluginDir);
  for (const item of list) {
    if (item && item.enabled) armScheduleTimer(pluginDir, item, workspaceDir, emitBus);
  }
}

export function manageSchedulesAction(pluginDir, args, workspaceDir, emitBus) {
  const act = String(args.action || "list").toLowerCase();
  const list = loadSchedulesFile(pluginDir);
  if (act === "list") return { ok: true, schedules: list };
  if (act === "create") {
    const command = String(args.command || "").trim();
    if (!command) return { ok: false, error: "Thiếu command." };
    const pol = checkCommandPolicy(pluginDir, command, workspaceDir);
    if (!pol.allowed) return { ok: false, error: pol.reason };
    const triggerType = args.triggerType === "file_watch" || args.watchPath
      ? "file_watch"
      : (args.once ? "once" : "interval");
    const watchPath = triggerType === "file_watch" ? String(args.watchPath || "").trim() : "";
    if (triggerType === "file_watch" && !watchPath) {
      return { ok: false, error: "Thiếu watchPath cho triggerType=file_watch." };
    }
    const item = {
      id: "sch_" + crypto.randomUUID().slice(0, 6),
      name: String(args.name || command.slice(0, 40)).trim(),
      triggerType,
      watchPath: watchPath || undefined,
      debounceMs: triggerType === "file_watch" ? Math.max(300, Math.min(30000, Number(args.debounceMs) || 1200)) : undefined,
      command,
      intervalSec: triggerType === "file_watch" ? undefined : Math.max(args.once ? 5 : 15, Math.min(86400, Number(args.intervalSec) || 300)),
      once: triggerType === "once",
      enabled: true,
      runCount: 0,
      lastRunAt: null,
      lastOk: null,
      lastOutput: "",
      createdAt: new Date().toISOString(),
    };
    list.push(item);
    saveSchedulesFile(pluginDir, list);
    armScheduleTimer(pluginDir, item, workspaceDir, emitBus);
    return { ok: true, created: item };
  }
  if (act === "delete") {
    const id = String(args.id || "").trim();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return { ok: false, error: `Không tìm thấy schedule id=${id}` };
    disarmSchedule(id);
    saveSchedulesFile(pluginDir, next);
    return { ok: true, deleted: id };
  }
  return { ok: false, error: `Action không hợp lệ: ${act}` };
}

// =========================================================================
// 6. Live IDE Context & Structured Diagnostics Cache
// =========================================================================
let liveIdeContextState = {
  activeFile: "",
  openTabs: [],
  selection: "",
  problems: [],
  terminalText: "",
  updatedAt: 0,
};

let cachedDiagnosticsState = {
  target: "",
  kind: "",
  ok: true,
  items: [],
  rawOutput: "",
  updatedAt: 0,
};

export function updateLiveIdeContext(partial = {}) {
  if (!partial || typeof partial !== "object") return liveIdeContextState;
  liveIdeContextState = {
    activeFile: typeof partial.activeFile === "string" ? partial.activeFile.slice(0, 320) : liveIdeContextState.activeFile,
    openTabs: Array.isArray(partial.openTabs) ? partial.openTabs.slice(0, 12).map((x) => String(x).slice(0, 100)) : liveIdeContextState.openTabs,
    selection: typeof partial.selection === "string" ? partial.selection.slice(0, 1600) : liveIdeContextState.selection,
    problems: Array.isArray(partial.problems) ? partial.problems.slice(0, 20).map((x) => String(x).slice(0, 300)) : liveIdeContextState.problems,
    terminalText: typeof partial.terminalText === "string" ? partial.terminalText.slice(0, 2000) : liveIdeContextState.terminalText,
    updatedAt: Date.now(),
  };
  return liveIdeContextState;
}

export function getLiveIdeContext() {
  return {
    ...liveIdeContextState,
    terminalSession: getTerminalBuffer(40),
    diagnostics: cachedDiagnosticsState,
  };
}

export function recordDiagnosticsCache({ target = "", kind = "", ok = true, rawOutput = "", items = [] }) {
  cachedDiagnosticsState = {
    target: String(target || ""),
    kind: String(kind || ""),
    ok: Boolean(ok),
    items: Array.isArray(items) ? items.slice(0, 40) : [],
    rawOutput: String(rawOutput || "").slice(0, 6000),
    updatedAt: Date.now(),
  };
  return cachedDiagnosticsState;
}

export function getDiagnosticsCache() {
  return cachedDiagnosticsState;
}
