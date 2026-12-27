import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { AsyncLocalStorage } from "async_hooks";
import sqlite3 from "sqlite3";
import { open } from "sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const COMMAND_LOGS_DB_PATH = path.join(
  __dirname,
  "data",
  "command_logs.sqlite",
);

const MAX_LOGS_PER_USER = 100;
const MAX_TOTAL_LOGS = 200000;
const RETENTION_MS = 45 * 24 * 60 * 60 * 1000; // 45 days
const MAX_COMMAND_LEN = 300;
const MAX_RESPONSE_LEN = 400;
const FLUSH_INTERVAL_MS = 2000;
const FLUSH_BATCH_SIZE = 50;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

const commandLogStorage = new AsyncLocalStorage();

let logsDb = null;
let initPromise = null;
let pendingLogs = [];
const dirtyUsers = new Set();
let flushTimer = null;
let pruneTimer = null;
let activeFlushPromise = null;
let activePrunePromise = null;

function truncate(str, maxLen) {
  if (typeof str !== "string") return "";
  const cleaned = str.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1) + "…";
}

export async function initCommandLogsDb(customPath = COMMAND_LOGS_DB_PATH) {
  if (logsDb) return logsDb;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const dir = path.dirname(customPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const db = await open({
      filename: customPath,
      driver: sqlite3.Database,
    });

    await db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
    );

    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_command_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL,
        response TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_command_logs_user_id
        ON user_command_logs (username COLLATE NOCASE, id DESC);
      CREATE INDEX IF NOT EXISTS idx_user_command_logs_created_at
        ON user_command_logs (created_at);
    `);

    logsDb = db;

    if (process.env.NODE_ENV !== "test") {
      if (!flushTimer) {
        flushTimer = setInterval(() => {
          flushCommandLogs().catch((err) =>
            console.error("[COMMAND_LOGS] Flush error:", err),
          );
        }, FLUSH_INTERVAL_MS);
        if (flushTimer.unref) flushTimer.unref();
      }
      if (!pruneTimer) {
        pruneTimer = setInterval(() => {
          pruneCommandLogs().catch((err) =>
            console.error("[COMMAND_LOGS] Prune error:", err),
          );
        }, PRUNE_INTERVAL_MS);
        if (pruneTimer.unref) pruneTimer.unref();
      }
    }

    return logsDb;
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

export function runWithCommandLogContext(fn) {
  const ctx = { responses: [] };
  return commandLogStorage.run(ctx, async () => {
    const result = await fn(ctx);
    return { result, responses: ctx.responses };
  });
}

export function captureCommandLogResponse(text) {
  const ctx = commandLogStorage.getStore();
  if (!ctx || !text) return;
  const cleaned = String(text).trim();
  if (!cleaned) return;
  if (ctx.responses.length < 5) {
    ctx.responses.push(cleaned);
  }
}

export function recordCommandLog({
  username,
  channel = "",
  command,
  response = "",
  createdAt = Date.now(),
}) {
  if (!username || !command) return;
  const normalizedUser = String(username).trim().toLowerCase();
  if (!normalizedUser) return;

  pendingLogs.push({
    username: normalizedUser,
    channel: String(channel || "").trim().toLowerCase(),
    command: truncate(String(command), MAX_COMMAND_LEN),
    response: truncate(String(response || ""), MAX_RESPONSE_LEN),
    createdAt: Number(createdAt) || Date.now(),
  });

  if (pendingLogs.length >= FLUSH_BATCH_SIZE) {
    flushCommandLogs().catch((err) =>
      console.error("[COMMAND_LOGS] Batch flush error:", err),
    );
  }
}

export async function flushCommandLogs() {
  if (activeFlushPromise) {
    await activeFlushPromise;
    if (pendingLogs.length === 0) return;
  }
  if (pendingLogs.length === 0) return;

  const runFlush = (async () => {
    while (pendingLogs.length > 0) {
      const batch = pendingLogs;
      pendingLogs = [];

      const db = await initCommandLogsDb();
      await db.exec("BEGIN TRANSACTION");
      try {
        const stmt = await db.prepare(
          "INSERT INTO user_command_logs (username, channel, command, response, created_at) VALUES (?, ?, ?, ?, ?)",
        );
        try {
          for (const entry of batch) {
            await stmt.run(
              entry.username,
              entry.channel,
              entry.command,
              entry.response,
              entry.createdAt,
            );
            dirtyUsers.add(entry.username);
          }
        } finally {
          await stmt.finalize();
        }
        await db.exec("COMMIT");
      } catch (err) {
        await db.exec("ROLLBACK").catch(() => {});
        if (pendingLogs.length < 1000) {
          pendingLogs = batch.concat(pendingLogs);
        }
        throw err;
      }
    }

    if (dirtyUsers.size >= 50) {
      pruneCommandLogs().catch((err) =>
        console.error("[COMMAND_LOGS] Auto-prune error:", err),
      );
    }
  })();

  activeFlushPromise = runFlush;
  try {
    await runFlush;
  } finally {
    if (activeFlushPromise === runFlush) {
      activeFlushPromise = null;
    }
  }
}

export async function pruneCommandLogs() {
  if (activePrunePromise) {
    await activePrunePromise;
    return;
  }

  const runPrune = (async () => {
    const db = await initCommandLogsDb();

    // 1. Trim per-user history to last MAX_LOGS_PER_USER for users with new logs
    const usersToPrune = Array.from(dirtyUsers);
    dirtyUsers.clear();

    for (const user of usersToPrune) {
      await db.run(
        `
        DELETE FROM user_command_logs
        WHERE username COLLATE NOCASE = ?
          AND id NOT IN (
            SELECT id FROM user_command_logs
            WHERE username COLLATE NOCASE = ?
            ORDER BY id DESC
            LIMIT ?
          )
        `,
        [user, user, MAX_LOGS_PER_USER],
      );
    }

    // 2. Enforce age retention (45 days)
    const cutoff = Date.now() - RETENTION_MS;
    await db.run("DELETE FROM user_command_logs WHERE created_at < ?", [
      cutoff,
    ]);

    // 3. Enforce global row cap to protect volume disk space
    const countRow = await db.get(
      "SELECT COUNT(*) AS cnt FROM user_command_logs",
    );
    if (countRow && countRow.cnt > MAX_TOTAL_LOGS) {
      const overflow = countRow.cnt - MAX_TOTAL_LOGS;
      await db.run(
        `
        DELETE FROM user_command_logs
        WHERE id IN (
          SELECT id FROM user_command_logs
          ORDER BY id ASC
          LIMIT ?
        )
        `,
        [overflow],
      );
    }
  })();

  activePrunePromise = runPrune;
  try {
    await runPrune;
  } finally {
    if (activePrunePromise === runPrune) {
      activePrunePromise = null;
    }
  }
}

export async function getUserCommandLogs(
  username,
  { limit = MAX_LOGS_PER_USER, channel = null } = {},
) {
  if (!username || !String(username).trim()) return [];
  const normalizedUser = String(username).trim().toLowerCase();
  const safeLimit = Math.max(
    1,
    Math.min(MAX_LOGS_PER_USER, parseInt(limit, 10) || MAX_LOGS_PER_USER),
  );

  // Flush any buffered logs for this user so the dashboard is always up to date
  if (pendingLogs.some((entry) => entry.username === normalizedUser)) {
    await flushCommandLogs();
  }

  const db = await initCommandLogsDb();

  if (channel && String(channel).trim()) {
    return db.all(
      `
      SELECT id, username, channel, command, response, created_at
      FROM user_command_logs
      WHERE username COLLATE NOCASE = ? AND channel COLLATE NOCASE = ?
      ORDER BY id DESC
      LIMIT ?
      `,
      [normalizedUser, String(channel).trim().toLowerCase(), safeLimit],
    );
  }

  return db.all(
    `
    SELECT id, username, channel, command, response, created_at
    FROM user_command_logs
    WHERE username COLLATE NOCASE = ?
    ORDER BY id DESC
    LIMIT ?
    `,
    [normalizedUser, safeLimit],
  );
}

export async function checkpointCommandLogsDb() {
  await flushCommandLogs();
  const db = await initCommandLogsDb();
  await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

export async function closeCommandLogsDb() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
  await flushCommandLogs().catch(() => {});
  if (activePrunePromise) {
    await activePrunePromise.catch(() => {});
  }
  if (logsDb) {
    await logsDb.close();
    logsDb = null;
    initPromise = null;
  }
}
