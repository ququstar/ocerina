import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const HELD = new Map();

function normKey(key) {
  const abs = path.resolve(key);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function tryReclaimStale(lockFile, staleMs) {
  const guardFile = `${lockFile}.reclaim`;
  let guardFd = null;
  try {
    guardFd = fs.openSync(guardFile, "wx");
  } catch {
    try {
      const gStat = fs.statSync(guardFile);
      if (Date.now() - gStat.mtimeMs > staleMs) fs.unlinkSync(guardFile);
    } catch {}
    return false;
  }
  try {
    const stat = fs.statSync(lockFile);
    if (Date.now() - stat.mtimeMs <= staleMs) return false;
    const staleTmp = `${lockFile}.stale.${process.pid}.${crypto.randomUUID()}`;
    fs.renameSync(lockFile, staleTmp);
    try { fs.unlinkSync(staleTmp); } catch {}
    return true;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(guardFd); } catch {}
    try { fs.unlinkSync(guardFile); } catch {}
  }
}

function releaseOwnedLock(lockFile, token) {
  try {
    if (fs.readFileSync(lockFile, "utf8") === token) fs.unlinkSync(lockFile);
  } catch {
    // lock already reclaimed or removed
  }
}

export function withFileLock(lockFile, fn, {
  staleMs = 15000,
  maxWaitMs = 15000,
  pollMs = 5,
  reentrantKey = null,
  timeoutError = () => new Error("file_lock_timeout"),
} = {}) {
  const key = normKey(reentrantKey ?? lockFile);
  const depth = HELD.get(key) ?? 0;
  if (depth > 0) return fn();
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const token = `${process.pid}:${Date.now()}:${crypto.randomUUID()}\n`;
  const deadline = Date.now() + maxWaitMs;
  let fd = null;
  let missingPermErrs = 0;
  while (fd === null) {
    let opened = null;
    try {
      opened = fs.openSync(lockFile, "wx");
      fs.writeFileSync(opened, token, "utf8");
      fd = opened;
    } catch (err) {
      if (opened !== null) {
        try { fs.closeSync(opened); } catch {}
        try { fs.unlinkSync(lockFile); } catch {}
        throw err;
      }
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(err?.code)) throw err;
      if ((err.code === "EACCES" || err.code === "EPERM") && !fs.existsSync(lockFile)) {
        missingPermErrs += 1;
        if (missingPermErrs >= 10) throw err;
      } else {
        missingPermErrs = 0;
      }
      if (tryReclaimStale(lockFile, staleMs)) continue;
      if (Date.now() >= deadline) throw timeoutError();
      Atomics.wait(WAIT_BUF, 0, 0, pollMs);
    }
  }
  HELD.set(key, depth + 1);
  try {
    return fn();
  } finally {
    if (depth === 0) HELD.delete(key);
    else HELD.set(key, depth);
    try { fs.closeSync(fd); } catch {}
    releaseOwnedLock(lockFile, token);
  }
}
