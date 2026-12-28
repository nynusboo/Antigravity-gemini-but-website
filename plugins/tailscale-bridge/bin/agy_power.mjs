import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

const BRAIN_ROOT = path.join(os.homedir(), ".gemini", "antigravity", "brain");
const CODE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".rs", ".py", ".go", ".java", ".css", ".html", ".json", ".toml"
]);
const IGNORE_DIRS = new Set([
  ".git", "node_modules", "target", ".venv", "venv", "__pycache__",
  "dist", ".next", ".backups", "chrome-profile", "checkpoints", "uploads_tmp", "journal_archive", "journal_blobs"
]);

let activeTurnCtx = { turnId: "", conversationId: "" };

function getCheckpointsDir(pluginDir) {
  const dir = path.join(pluginDir, "checkpoints");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getCheckpointFile(pluginDir, turnId) {
  const safeId = String(turnId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  if (!safeId) return "";
  return path.join(getCheckpointsDir(pluginDir), `${safeId}.json`);
}

function pruneOldCheckpoints(pluginDir, maxKeep = 40) {
  try {
    const dir = getCheckpointsDir(pluginDir);
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const full = path.join(dir, f);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch {}
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(maxKeep)) {
      try { fs.unlinkSync(old.full); } catch {}
    }
  } catch {
    // ignore
  }
}

export function beginTurnCheckpoint(pluginDir, turnId, conversationId = "") {
  const id = String(turnId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || `turn_${Date.now()}`;
  activeTurnCtx = { turnId: id, conversationId: String(conversationId || "").trim() };
  return id;
}

export function getActiveTurnId() {
  return activeTurnCtx.turnId || "";
}

export function snapshotBeforeEdit(pluginDir, absPath) {
  const resolved = path.resolve(absPath);
  if (!activeTurnCtx.turnId) {
    activeTurnCtx.turnId = `turn_${Date.now()}`;
  }
  const cpPath = getCheckpointFile(pluginDir, activeTurnCtx.turnId);
  if (!cpPath) return null;

  let cp;
  if (fs.existsSync(cpPath)) {
    try { cp = JSON.parse(fs.readFileSync(cpPath, "utf8")); } catch { cp = null; }
  }
  if (!cp || typeof cp !== "object") {
    cp = {
      turnId: activeTurnCtx.turnId,
      conversationId: activeTurnCtx.conversationId || "",
      createdAt: new Date().toISOString(),
      status: "pending",
      files: {},
    };
  }
  const key = resolved.toLowerCase();
  if (!cp.files[key]) {
    const existed = fs.existsSync(resolved);
    let originalContent = "";
    if (existed) {
      try {
        const st = fs.statSync(resolved);
        if (st.size <= 2 * 1024 * 1024) {
          originalContent = fs.readFileSync(resolved, "utf8");
        } else {
          return cp.turnId;
        }
      } catch {
        return cp.turnId;
      }
    }
    cp.files[key] = {
      path: resolved,
      existed,
      originalContent,
      reverted: false,
      firstEditAt: new Date().toISOString(),
    };
    cp.updatedAt = new Date().toISOString();
    const tmp = `${cpPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cp), "utf8");
    fs.renameSync(tmp, cpPath);
    pruneOldCheckpoints(pluginDir);
  }
  return cp.turnId;
}

// Clean LCS line diff with context folding (3 lines around each change)
export function computeLineDiff(oldText, newText, maxRenderedLines = 500) {
  const oldLines = oldText === "" ? [] : String(oldText).replace(/\r\n/g, "\n").split("\n");
  const newLines = newText === "" ? [] : String(newText).replace(/\r\n/g, "\n").split("\n");

  // Trim shared prefix/suffix for O(diff) speed on large files
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }

  const midOld = oldLines.slice(start, endOld + 1);
  const midNew = newLines.slice(start, endNew + 1);
  const rawOps = [];

  for (let i = 0; i < start; i += 1) {
    rawOps.push({ type: "ctx", oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  if (midOld.length * midNew.length <= 250000) {
    // Exact LCS DP on changed middle region
    const m = midOld.length;
    const n = midNew.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const a = dp[(i + 1) * stride + j];
          const b = dp[i * stride + (j + 1)];
          dp[i * stride + j] = a >= b ? a : b;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        rawOps.push({ type: "ctx", oldLine: start + i + 1, newLine: start + j + 1, text: midOld[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        rawOps.push({ type: "del", oldLine: start + i + 1, newLine: null, text: midOld[i] });
        i += 1;
      } else {
        rawOps.push({ type: "add", oldLine: null, newLine: start + j + 1, text: midNew[j] });
        j += 1;
      }
    }
    while (i < m) {
      rawOps.push({ type: "del", oldLine: start + i + 1, newLine: null, text: midOld[i] });
      i += 1;
    }
    while (j < n) {
      rawOps.push({ type: "add", oldLine: null, newLine: start + j + 1, text: midNew[j] });
      j += 1;
    }
  } else {
    // Fallback for huge rewrites
    for (let i = 0; i < midOld.length; i += 1) {
      rawOps.push({ type: "del", oldLine: start + i + 1, newLine: null, text: midOld[i] });
    }
    for (let j = 0; j < midNew.length; j += 1) {
      rawOps.push({ type: "add", oldLine: null, newLine: start + j + 1, text: midNew[j] });
    }
  }

  for (let k = 0; k < oldLines.length - 1 - endOld; k += 1) {
    const oi = endOld + 1 + k;
    const ni = endNew + 1 + k;
    rawOps.push({ type: "ctx", oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] });
  }

  let added = 0;
  let removed = 0;
  const changeIdx = [];
  for (let i = 0; i < rawOps.length; i += 1) {
    if (rawOps[i].type === "add") { added += 1; changeIdx.push(i); }
    else if (rawOps[i].type === "del") { removed += 1; changeIdx.push(i); }
  }

  if (!changeIdx.length) {
    return { added: 0, removed: 0, lines: [], truncated: false };
  }

  // Keep 3 context lines around every changed line, fold untouched stretches into hunk separators
  const keep = new Uint8Array(rawOps.length);
  for (const idx of changeIdx) {
    const lo = Math.max(0, idx - 3);
    const hi = Math.min(rawOps.length - 1, idx + 3);
    for (let k = lo; k <= hi; k += 1) keep[k] = 1;
  }

  const out = [];
  let skipping = false;
  let skippedCount = 0;
  let truncated = false;
  for (let i = 0; i < rawOps.length; i += 1) {
    if (keep[i]) {
      if (skipping && skippedCount > 0) {
        out.push({ type: "fold", text: `··· ${skippedCount} unchanged lines ···` });
        skippedCount = 0;
      }
      skipping = false;
      out.push(rawOps[i]);
      if (out.length >= maxRenderedLines) {
        truncated = true;
        break;
      }
    } else {
      skipping = true;
      skippedCount += 1;
    }
  }
  if (!truncated && skipping && skippedCount > 0) {
    out.push({ type: "fold", text: `··· ${skippedCount} unchanged lines ···` });
  }

  // Group contiguous change clusters into numbered hunks for per-hunk Reject/Accept
  const hunks = [];
  let curHunk = null;
  for (let i = 0; i < rawOps.length; i += 1) {
    const op = rawOps[i];
    if (op.type === "add" || op.type === "del") {
      if (!curHunk) {
        curHunk = {
          hunkId: hunks.length + 1,
          oldLines: [],
          newLines: [],
          oldStart: op.oldLine,
          newStart: op.newLine,
          added: 0,
          removed: 0,
        };
        hunks.push(curHunk);
      }
      if (op.type === "del") {
        if (curHunk.oldStart == null) curHunk.oldStart = op.oldLine;
        curHunk.oldLines.push(op.text);
        curHunk.removed += 1;
      } else {
        if (curHunk.newStart == null) curHunk.newStart = op.newLine;
        curHunk.newLines.push(op.text);
        curHunk.added += 1;
      }
      op.hunkId = curHunk.hunkId;
    } else if (curHunk) {
      // Allow up to 1 unchanged line inside a single hunk only if immediately followed by another change
      const nextOp = rawOps[i + 1];
      if (nextOp && (nextOp.type === "add" || nextOp.type === "del")) {
        curHunk.oldLines.push(op.text);
        curHunk.newLines.push(op.text);
        op.hunkId = curHunk.hunkId;
      } else {
        curHunk = null;
      }
    }
  }
  // Fill fallback newStart/oldStart for pure-delete or pure-insert hunks
  for (const h of hunks) {
    if (h.newStart == null) {
      const idx = rawOps.findIndex((o) => o.hunkId === h.hunkId);
      let prevNew = 0;
      for (let k = idx - 1; k >= 0; k -= 1) {
        if (rawOps[k].newLine != null) { prevNew = rawOps[k].newLine; break; }
      }
      h.newStart = prevNew + 1;
    }
    if (h.oldStart == null) h.oldStart = 1;
  }

  return { added, removed, lines: out, hunks, truncated };
}

export function getTurnDiff(pluginDir, turnId, workspaceDir = "") {
  const cpPath = getCheckpointFile(pluginDir, turnId);
  if (!cpPath || !fs.existsSync(cpPath)) {
    return { ok: false, error: `Không tìm thấy checkpoint cho turn "${turnId}".`, files: [] };
  }
  const cp = JSON.parse(fs.readFileSync(cpPath, "utf8"));
  const files = [];
  for (const entry of Object.values(cp.files || {})) {
    const abs = entry.path;
    const currentExists = fs.existsSync(abs);
    let currentContent = "";
    if (currentExists) {
      try { currentContent = fs.readFileSync(abs, "utf8"); } catch {}
    }
    const diff = computeLineDiff(entry.existed ? entry.originalContent : "", currentExists ? currentContent : "");
    const relPath = workspaceDir && abs.toLowerCase().startsWith(path.resolve(workspaceDir).toLowerCase() + path.sep)
      ? path.relative(workspaceDir, abs).replace(/\\/g, "/")
      : abs.replace(/\\/g, "/");
    files.push({
      path: abs,
      relPath,
      existed: Boolean(entry.existed),
      currentExists,
      reverted: Boolean(entry.reverted),
      added: diff.added,
      removed: diff.removed,
      lines: diff.lines,
      hunks: (diff.hunks || []).map((h) => ({
        hunkId: h.hunkId,
        oldStart: h.oldStart,
        newStart: h.newStart,
        added: h.added,
        removed: h.removed,
      })),
      truncated: diff.truncated,
    });
  }
  return {
    ok: true,
    turnId: cp.turnId,
    conversationId: cp.conversationId || "",
    status: cp.status || "pending",
    createdAt: cp.createdAt,
    files,
  };
}

export function revertCheckpoint(pluginDir, turnId, targetFilePath = "") {
  const cpPath = getCheckpointFile(pluginDir, turnId);
  if (!cpPath || !fs.existsSync(cpPath)) {
    return { ok: false, error: `Không tìm thấy checkpoint "${turnId}".` };
  }
  const cp = JSON.parse(fs.readFileSync(cpPath, "utf8"));
  const entries = Object.values(cp.files || {});
  if (!entries.length) return { ok: false, error: "Checkpoint không có file nào." };

  const targetNorm = targetFilePath ? path.resolve(targetFilePath).toLowerCase() : "";
  const restored = [];
  for (const entry of entries) {
    if (targetNorm && path.resolve(entry.path).toLowerCase() !== targetNorm) continue;
    if (entry.existed) {
      fs.mkdirSync(path.dirname(entry.path), { recursive: true });
      const tmp = `${entry.path}.agy_revert_tmp`;
      fs.writeFileSync(tmp, entry.originalContent ?? "", "utf8");
      fs.renameSync(tmp, entry.path);
      entry.reverted = true;
      restored.push({ path: entry.path, action: "restored" });
    } else {
      if (fs.existsSync(entry.path)) {
        fs.unlinkSync(entry.path);
      }
      entry.reverted = true;
      restored.push({ path: entry.path, action: "deleted_new_file" });
    }
  }
  if (!restored.length) {
    return { ok: false, error: `Không tìm thấy file "${targetFilePath}" trong checkpoint "${turnId}".` };
  }
  const allReverted = entries.every((e) => e.reverted);
  cp.status = allReverted ? "reverted" : "partial_revert";
  cp.updatedAt = new Date().toISOString();
  const tmpCp = `${cpPath}.tmp`;
  fs.writeFileSync(tmpCp, JSON.stringify(cp), "utf8");
  fs.renameSync(tmpCp, cpPath);
  return { ok: true, turnId: cp.turnId, status: cp.status, restored };
}

export function revertSingleHunk(pluginDir, turnId, targetFilePath, hunkId) {
  const cpPath = getCheckpointFile(pluginDir, turnId);
  if (!cpPath || !fs.existsSync(cpPath)) {
    return { ok: false, error: `Không tìm thấy checkpoint "${turnId}".` };
  }
  const cp = JSON.parse(fs.readFileSync(cpPath, "utf8"));
  const targetNorm = path.resolve(targetFilePath).toLowerCase();
  const entry = Object.values(cp.files || {}).find((e) => path.resolve(e.path).toLowerCase() === targetNorm);
  if (!entry) return { ok: false, error: `Không tìm thấy file trong checkpoint "${turnId}".` };
  if (!fs.existsSync(entry.path)) return { ok: false, error: "File hiện tại không còn tồn tại trên đĩa." };

  const currentRaw = fs.readFileSync(entry.path, "utf8");
  const eol = currentRaw.includes("\r\n") ? "\r\n" : "\n";
  const diff = computeLineDiff(entry.existed ? entry.originalContent : "", currentRaw, 20000);
  const hunk = (diff.hunks || []).find((h) => Number(h.hunkId) === Number(hunkId));
  if (!hunk) return { ok: false, error: `Không tìm thấy hunk #${hunkId}.` };

  const curLines = currentRaw === "" ? [] : currentRaw.replace(/\r\n/g, "\n").split("\n");
  const startIdx = Math.max(0, (hunk.newStart || 1) - 1);
  const delCount = hunk.newLines.length;
  // Verify exact slice match before reverse patching
  const slice = curLines.slice(startIdx, startIdx + delCount);
  if (delCount > 0 && slice.join("\n") !== hunk.newLines.join("\n")) {
    return { ok: false, error: `Hunk #${hunkId} không còn khớp với nội dung file hiện tại.` };
  }
  curLines.splice(startIdx, delCount, ...hunk.oldLines);
  const nextRaw = curLines.join(eol);
  const tmp = `${entry.path}.agy_hunk_tmp`;
  fs.writeFileSync(tmp, nextRaw, "utf8");
  fs.renameSync(tmp, entry.path);
  return { ok: true, turnId, path: entry.path, hunkId: Number(hunkId) };
}

export function keepCheckpoint(pluginDir, turnId) {
  const cpPath = getCheckpointFile(pluginDir, turnId);
  if (!cpPath || !fs.existsSync(cpPath)) {
    return { ok: false, error: `Không tìm thấy checkpoint "${turnId}".` };
  }
  const cp = JSON.parse(fs.readFileSync(cpPath, "utf8"));
  cp.status = "kept";
  cp.updatedAt = new Date().toISOString();
  const tmpCp = `${cpPath}.tmp`;
  fs.writeFileSync(tmpCp, JSON.stringify(cp), "utf8");
  fs.renameSync(tmpCp, cpPath);
  return { ok: true, turnId: cp.turnId, status: cp.status };
}

export function listCheckpoints(pluginDir, limit = 15) {
  const dir = getCheckpointsDir(pluginDir);
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const full = path.join(dir, f);
      try {
        const cp = JSON.parse(fs.readFileSync(full, "utf8"));
        return {
          turnId: cp.turnId,
          conversationId: cp.conversationId || "",
          status: cp.status || "pending",
          createdAt: cp.createdAt || "",
          files: Object.values(cp.files || {}).map((x) => ({
            path: x.path,
            existed: Boolean(x.existed),
            reverted: Boolean(x.reverted),
          })),
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return files.slice(0, Math.max(1, Math.min(50, Number(limit) || 15)));
}

// =========================================================================
// Code Intelligence / LSP-like Symbol Navigation (JS/TS/Rust/Python)
// =========================================================================
function walkCodeFiles(rootDir, maxFiles = 1200) {
  const out = [];
  const stack = [rootDir];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name)) stack.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (CODE_EXTS.has(ext)) out.push(full);
      }
    }
  }
  return out;
}

export function extractFileSymbols(absPath) {
  const raw = fs.readFileSync(absPath, "utf8");
  const ext = path.extname(absPath).toLowerCase();
  const lines = raw.split(/\r?\n/);
  const symbols = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
    let m;
    if (ext === ".rs") {
      if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
        symbols.push({ kind: "fn", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
        symbols.push({ kind: m[1], name: m[2], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = trimmed.match(/^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/))) {
        symbols.push({ kind: "impl", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      }
    } else if (ext === ".py") {
      if ((m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
        symbols.push({ kind: "def", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
        symbols.push({ kind: "class", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      }
    } else {
      // JS / TS / MJS / CJS / JSX / TSX
      if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/))) {
        symbols.push({ kind: "function", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/))) {
        symbols.push({ kind: m[1], name: m[2], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/))) {
        symbols.push({ kind: "arrow_fn", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?function\b/))) {
        symbols.push({ kind: "function", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
      } else if ((m = line.match(/^\s{2,4}(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/))) {
        if (!/^(if|for|while|switch|catch|function|return)$/.test(m[1])) {
          symbols.push({ kind: "method", name: m[1], line: i + 1, signature: trimmed.slice(0, 120) });
        }
      }
    }
  }
  return symbols;
}

export function findSymbolDefinitions(rootDir, symbolName, maxResults = 30) {
  const sym = String(symbolName || "").trim();
  if (!sym) return [];
  const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defRegexes = [
    new RegExp(`\\b(?:function\\*?|class|interface|type|enum|struct|trait|fn|def|mod)\\s+${esc}\\b`),
    new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=`),
    new RegExp(`^\\s{1,8}(?:async\\s+)?${esc}\\s*\\([^)]*\\)\\s*\\{`),
    new RegExp(`\\b${esc}\\s*:\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*=>)`),
  ];
  const files = walkCodeFiles(rootDir);
  const results = [];
  for (const full of files) {
    if (results.length >= maxResults) break;
    let raw;
    try {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      raw = fs.readFileSync(full, "utf8");
    } catch { continue; }
    if (!raw.includes(sym)) continue;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (results.length >= maxResults) break;
      const ln = lines[i];
      if (!ln.includes(sym)) continue;
      if (defRegexes.some((re) => re.test(ln))) {
        results.push({
          file: path.relative(rootDir, full).replace(/\\/g, "/"),
          absPath: full,
          line: i + 1,
          text: ln.trim().slice(0, 160),
        });
      }
    }
  }
  return results;
}

export function findSymbolReferences(rootDir, symbolName, maxResults = 100) {
  const sym = String(symbolName || "").trim();
  if (!sym) return [];
  const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`);
  const files = walkCodeFiles(rootDir);
  const results = [];
  for (const full of files) {
    if (results.length >= maxResults) break;
    let raw;
    try {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      raw = fs.readFileSync(full, "utf8");
    } catch { continue; }
    if (!raw.includes(sym)) continue;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (results.length >= maxResults) break;
      if (wordRe.test(lines[i])) {
        results.push({
          file: path.relative(rootDir, full).replace(/\\/g, "/"),
          absPath: full,
          line: i + 1,
          text: lines[i].trim().slice(0, 160),
        });
      }
    }
  }
  return results;
}

export function renameSymbolAcrossFiles(pluginDir, rootDir, oldName, newName, dryRun = true) {
  const oldSym = String(oldName || "").trim();
  const newSym = String(newName || "").trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(oldSym) || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(newSym)) {
    return { ok: false, error: "Tên symbol phải là định danh hợp lệ (A-Za-z0-9_$)." };
  }
  const esc = oldSym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`, "g");
  const files = fs.statSync(rootDir).isFile() ? [rootDir] : walkCodeFiles(rootDir);
  const plan = [];
  let totalReplacements = 0;
  for (const full of files) {
    let raw;
    try {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      raw = fs.readFileSync(full, "utf8");
    } catch { continue; }
    if (!raw.includes(oldSym)) continue;
    const matches = raw.match(wordRe);
    if (!matches || !matches.length) continue;
    totalReplacements += matches.length;
    plan.push({
      file: full,
      count: matches.length,
      nextContent: dryRun ? null : raw.replace(wordRe, newSym),
    });
  }
  if (!dryRun) {
    for (const p of plan) {
      snapshotBeforeEdit(pluginDir, p.file);
      const tmp = `${p.file}.agy_ren_tmp`;
      fs.writeFileSync(tmp, p.nextContent, "utf8");
      fs.renameSync(tmp, p.file);
    }
  }
  return {
    ok: true,
    dryRun,
    oldName: oldSym,
    newName: newSym,
    filesCount: plan.length,
    totalReplacements,
    files: plan.map((p) => ({ file: p.file, count: p.count })),
  };
}

// =========================================================================
// Compact Auto-Context Rules Summary (for first turn of conversation)
// =========================================================================
export function buildAutoRulesSummary(workspaceDir) {
  const candidates = [
    path.join(workspaceDir, "AGENTS.md"),
    path.join(workspaceDir, "GEMINI.md"),
  ];
  const parts = [];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = fs.readFileSync(p, "utf8").trim();
      if (!raw) continue;
      // Extract headings & bullet invariants compactly (<= 1100 chars)
      const condensed = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && (l.startsWith("#") || l.startsWith("-") || l.startsWith("1.") || l.startsWith("2.") || l.includes("CẤM") || l.includes("TUYỆT ĐỐI") || l.includes("0 `:has()`")))
        .join("\n")
        .slice(0, 1100);
      parts.push(`[${path.basename(p)}]:\n${condensed}`);
    } catch {}
  }
  return parts.join("\n\n");
}

// =========================================================================
// Isolated Hidden Browser Automation via CDP (127.0.0.1:9333)
// Never opens Chrome visibly, never touches gemini.google.com tab!
// =========================================================================
let _testTargetId = "";
let _lastBrowserUrl = "";
let _testConsoleErrors = [];

async function connectBrowserCdp(port = 9333) {
  const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) });
  if (!verRes.ok) throw new Error(`Chrome CDP (port ${port}) chưa chạy.`);
  const ver = await verRes.json();
  if (!ver.webSocketDebuggerUrl) throw new Error("Không lấy được browser webSocketDebuggerUrl.");
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const eventListeners = [];
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Browser CDP timeout")), 4500);
    ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener("error", (e) => { clearTimeout(t); reject(new Error(e?.message || "WS error")); }, { once: true });
  });
  ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
      else entry.resolve(msg.result || {});
    } else if (msg.method) {
      for (const fn of eventListeners) {
        try { fn(msg); } catch {}
      }
    }
  });
  const call = (method, params = {}, sessionId = undefined, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    ws.send(JSON.stringify(payload));
  });
  return {
    ws,
    call,
    onEvent: (fn) => eventListeners.push(fn),
    close: () => { try { ws.close(); } catch {} },
  };
}

export async function executeBrowserAction(args, ctx) {
  const { pluginDir, geminiBrowser, conversationId } = ctx;
  const action = String(args.action || "inspect").toLowerCase();
  const port = geminiBrowser?.port || 9333;

  // Đảm bảo Chrome nền đã chạy ở chế độ ẩn
  if (geminiBrowser && !(await geminiBrowser.cdpAlive())) {
    await geminiBrowser.launch({ visible: false });
  }

  const cdp = await connectBrowserCdp(port);
  try {
    if (action === "close") {
      if (_testTargetId) {
        await cdp.call("Target.closeTarget", { targetId: _testTargetId }).catch(() => {});
        _testTargetId = "";
        _testConsoleErrors = [];
      }
      _lastBrowserUrl = "";
      return { ok: true, text: "Đã đóng tab browser ẩn dùng cho kiểm thử." };
    }

    // Kiểm tra target ẩn hiện tại còn sống không
    let targetId = _testTargetId;
    if (targetId) {
      const { targetInfos } = await cdp.call("Target.getTargets").catch(() => ({ targetInfos: [] }));
      if (!Array.isArray(targetInfos) || !targetInfos.some((t) => t.targetId === targetId)) {
        targetId = "";
        _testTargetId = "";
      }
    }
    if (!targetId) {
      const startUrl = (action !== "navigate" && /^https?:\/\//i.test(_lastBrowserUrl)) ? _lastBrowserUrl : "about:blank";
      const created = await cdp.call("Target.createTarget", {
        url: startUrl,
        hidden: true,
        width: 1280,
        height: 800,
      });
      targetId = created.targetId;
      _testTargetId = targetId;
      _testConsoleErrors = [];
      if (startUrl !== "about:blank") {
        await new Promise((r) => setTimeout(r, 900));
      }
    }

    const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
    cdp.onEvent((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.exceptionThrown") {
        const txt = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || "JS exception";
        _testConsoleErrors.push(String(txt).slice(0, 300));
        if (_testConsoleErrors.length > 30) _testConsoleErrors.shift();
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        if (txt) _testConsoleErrors.push(String(txt).slice(0, 300));
        if (_testConsoleErrors.length > 30) _testConsoleErrors.shift();
      }
    });

    await cdp.call("Page.enable", {}, sessionId);
    await cdp.call("Runtime.enable", {}, sessionId);
    await cdp.call("Emulation.setDeviceMetricsOverride", {
      width: Number(args.width) || 1280,
      height: Number(args.height) || 800,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId).catch(() => {});

    if (action === "navigate") {
      const url = String(args.url || "").trim();
      if (!/^https?:\/\//i.test(url)) return { ok: false, text: "URL phải bắt đầu bằng http:// hoặc https://." };
      if (/^https?:\/\/(www\.)?gemini\.google\.com/i.test(url)) {
        return { ok: false, text: "Không được điều hướng tab kiểm thử tới gemini.google.com để tránh xung đột phiên chat." };
      }
      _testConsoleErrors = [];
      _lastBrowserUrl = url;
      await cdp.call("Page.navigate", { url }, sessionId);
      const waitMs = Math.max(500, Math.min(12000, Number(args.waitMs) || 2200));
      await new Promise((r) => setTimeout(r, waitMs));
      const info = await cdp.call("Runtime.evaluate", {
        returnByValue: true,
        expression: `({ title: document.title, url: location.href, text: (document.body?.innerText || "").slice(0, 4000) })`,
      }, sessionId);
      const v = info?.result?.value || {};
      return {
        ok: true,
        text: `Navigated: ${v.url || url}\nTitle: ${v.title || ""}\nConsoleErrors: ${_testConsoleErrors.length}\n\n${v.text || "(trống)"}`,
      };
    }

    if (action === "inspect") {
      const info = await cdp.call("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const controls = Array.from(document.querySelectorAll("a, button, input, textarea, select, [role='button']"))
            .filter(vis)
            .slice(0, 45)
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              id: el.id || undefined,
              name: el.getAttribute("name") || undefined,
              type: el.getAttribute("type") || undefined,
              text: (el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim().slice(0, 60),
            }));
          return {
            title: document.title,
            url: location.href,
            text: (document.body?.innerText || "").slice(0, 6000),
            controls,
          };
        })()`,
      }, sessionId);
      const v = info?.result?.value || {};
      return {
        ok: true,
        text: JSON.stringify({ ...v, consoleErrors: _testConsoleErrors.slice(-10) }, null, 2),
      };
    }

    if (action === "click") {
      const sel = String(args.selector || "").trim();
      const textMatch = String(args.text || "").trim();
      if (!sel && !textMatch) return { ok: false, text: "Cần truyền selector hoặc text để click." };
      const r = await cdp.call("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          let el = ${JSON.stringify(sel)} ? document.querySelector(${JSON.stringify(sel)}) : null;
          if (!el && ${JSON.stringify(textMatch)}) {
            const want = ${JSON.stringify(textMatch.toLowerCase())};
            el = Array.from(document.querySelectorAll("button, a, [role='button'], input[type='submit']"))
              .find((x) => (x.innerText || x.value || x.getAttribute("aria-label") || "").toLowerCase().includes(want));
          }
          if (!el) return { ok: false, error: "Không tìm thấy phần tử." };
          el.scrollIntoView({ block: "center" });
          el.click();
          return { ok: true, tag: el.tagName, text: (el.innerText || "").trim().slice(0, 80) };
        })()`,
      }, sessionId);
      await new Promise((res) => setTimeout(res, 500));
      const v = r?.result?.value || { ok: false, error: "Eval failed" };
      return { ok: Boolean(v.ok), text: JSON.stringify(v) };
    }

    if (action === "type") {
      const sel = String(args.selector || "").trim();
      const text = String(args.text ?? "");
      if (!sel) return { ok: false, text: "Cần truyền selector cho action type." };
      const r = await cdp.call("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) return { ok: false, error: "Không tìm thấy selector." };
          el.focus();
          if ("value" in el) {
            el.value = ${JSON.stringify(text)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            el.textContent = ${JSON.stringify(text)};
            el.dispatchEvent(new InputEvent("input", { bubbles: true }));
          }
          return { ok: true, tag: el.tagName };
        })()`,
      }, sessionId);
      if (args.submit) {
        await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
        await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
      }
      const v = r?.result?.value || { ok: false };
      return { ok: Boolean(v.ok), text: JSON.stringify(v) };
    }

    if (action === "eval") {
      const script = String(args.script || "").trim();
      if (!script) return { ok: false, text: "Thiếu script." };
      const r = await cdp.call("Runtime.evaluate", {
        expression: script,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      if (r.exceptionDetails) {
        return { ok: false, text: `JS Error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}` };
      }
      const val = r?.result?.value;
      return { ok: true, text: typeof val === "string" ? val : JSON.stringify(val, null, 2) };
    }

    if (action === "screenshot") {
      const cid = String(conversationId || "").trim();
      const outDir = cid && /^[a-f0-9-]{8,64}$/i.test(cid)
        ? path.join(BRAIN_ROOT, cid, "scratch")
        : path.join(pluginDir, "screenshots");
      fs.mkdirSync(outDir, { recursive: true });
      const fileName = `browser_${Date.now()}_${crypto.randomBytes(2).toString("hex")}.png`;
      const outPath = path.join(outDir, fileName);

      // Chụp ảnh chuẩn Chromium Headless với profile tạm biệt lập (~1.5s, tuyệt đối không hiện cửa sổ)
      let curUrl = String(args.url || "").trim();
      if (!/^https?:\/\//i.test(curUrl)) {
        const curUrlRes = await cdp.call("Runtime.evaluate", { returnByValue: true, expression: "location.href" }, sessionId, 3000).catch(() => null);
        const fromTab = String(curUrlRes?.result?.value || "").trim();
        if (/^https?:\/\//i.test(fromTab)) curUrl = fromTab;
        else if (/^https?:\/\//i.test(_lastBrowserUrl)) curUrl = _lastBrowserUrl;
      }
      if (!/^https?:\/\//i.test(curUrl)) {
        return { ok: false, text: "Chưa có URL http/https đang mở để chụp ảnh màn hình." };
      }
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
      const chromeBin = chromeCandidates.find((p) => p && fs.existsSync(p));
      if (!chromeBin) return { ok: false, text: "Không tìm thấy Chrome/Edge để chụp screenshot headless." };
      const w = Number(args.width) || 1280;
      const h = Number(args.height) || 800;
      const tmpProf = path.join(os.tmpdir(), `agy_shot_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`);
      const shotErr = await new Promise((resolve) => {
        execFile(
          chromeBin,
          ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", `--user-data-dir=${tmpProf}`, `--window-size=${w},${h}`, `--screenshot=${outPath}`, curUrl],
          { timeout: 14000, windowsHide: true },
          (err, _so, se) => resolve(err ? `${err.message} ${String(se || "").slice(0, 200)}` : "")
        );
      });
      try { fs.rmSync(tmpProf, { recursive: true, force: true }); } catch {}
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) {
        return { ok: true, text: `Đã chụp ảnh trang web lưu tại: ${outPath}`, resolvedPath: outPath };
      }
      return { ok: false, text: `Không chụp được ảnh màn hình (${curUrl}): ${shotErr || "file trống"}` };
    }

    return { ok: false, text: `Action browser không hợp lệ: ${action}` };
  } finally {
    cdp.close();
  }
}
