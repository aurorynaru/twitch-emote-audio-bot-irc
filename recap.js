// Yearly recap tracking. Everything is saved per channel in its own database, so
// uploading a database or resetting the economy cannot erase the year.
//
// Recorders only touch memory and never throw into chat handling; a timer writes the
// buffered totals every couple of seconds.
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { open } from "sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const RECAP_DB_PATH = path.join(__dirname, "data", "recap.sqlite");
// Decides when a day, a month and the year start.
export const RECAP_TIMEZONE = "Europe/Stockholm";

const FLUSH_INTERVAL_MS = 2000;
const ROWS_PER_STATEMENT = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

const localTime = new Intl.DateTimeFormat("en-CA", {
  timeZone: RECAP_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

export function recapTime(timestamp = Date.now()) {
  const parts = {};
  for (const { type, value } of localTime.formatToParts(timestamp))
    parts[type] = value;
  return {
    year: Number(parts.year),
    month: `${parts.year}-${parts.month}`,
    day: `${parts.year}-${parts.month}-${parts.day}`,
    hour: parts.hour,
  };
}

// A stream belongs to the day it started, also after midnight. One that stays live for
// 24 hours or more (reruns) moves on to the next day every 24 hours.
function streamDay(startedAt, at) {
  const daysLive = Math.max(0, Math.floor((at - startedAt) / DAY_MS));
  const firstDay = Date.parse(recapTime(startedAt).day);
  return new Date(firstDay + daysLive * DAY_MS).toISOString().slice(0, 10);
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS recap_meta (key TEXT PRIMARY KEY, value TEXT);
  -- One row per day the channel was live, see streamDay().
  CREATE TABLE IF NOT EXISTS recap_stream_days (
    channel TEXT NOT NULL, day TEXT NOT NULL,
    PRIMARY KEY (channel, day)
  ) WITHOUT ROWID;
  -- Stream days on which the user typed while the channel was live.
  CREATE TABLE IF NOT EXISTS recap_watch_days (
    channel TEXT NOT NULL, username TEXT NOT NULL, day TEXT NOT NULL,
    PRIMARY KEY (channel, username, day)
  ) WITHOUT ROWID;
  -- Messages and successful commands per calendar day, live or offline.
  CREATE TABLE IF NOT EXISTS recap_user_days (
    channel TEXT NOT NULL, username TEXT NOT NULL, day TEXT NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0, commands INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, username, day)
  ) WITHOUT ROWID;
  -- kind: command, emote, showemote, playsound, catch, game, duel, duel_won, hour, presence.
  -- best is the largest single amount, such as the biggest gamble win.
  CREATE TABLE IF NOT EXISTS recap_counts (
    channel TEXT NOT NULL, username TEXT NOT NULL, kind TEXT NOT NULL,
    name TEXT NOT NULL, month TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0, best INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, username, kind, name, month)
  ) WITHOUT ROWID;
  -- Keeps getPlaysoundPlays fast for the public dashboard
  CREATE INDEX IF NOT EXISTS recap_playsound_plays
    ON recap_counts (channel, name, total) WHERE kind = 'playsound';
  CREATE TABLE IF NOT EXISTS recap_points (
    channel TEXT NOT NULL, username TEXT NOT NULL, month TEXT NOT NULL,
    gained INTEGER NOT NULL DEFAULT 0, lost INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, username, month)
  ) WITHOUT ROWID;
  -- Every login seen for a Twitch account, so a renamed user keeps one recap.
  CREATE TABLE IF NOT EXISTS recap_identities (
    twitch_user_id TEXT NOT NULL, login TEXT NOT NULL,
    PRIMARY KEY (twitch_user_id, login)
  ) WITHOUT ROWID;
  -- Shared balances and XP when the year (or tracking) started.
  CREATE TABLE IF NOT EXISTS recap_year_start (
    year INTEGER NOT NULL, username TEXT NOT NULL,
    points INTEGER NOT NULL, xp INTEGER NOT NULL,
    PRIMARY KEY (year, username)
  ) WITHOUT ROWID;
`;

// key: how many leading columns identify a row. merge: what to do with the rest.
const TABLES = {
  recap_stream_days: { columns: ["channel", "day"], key: 2, merge: {} },
  recap_watch_days: {
    columns: ["channel", "username", "day"],
    key: 3,
    merge: {},
  },
  recap_user_days: {
    columns: ["channel", "username", "day", "messages", "commands"],
    key: 3,
    merge: { messages: "sum", commands: "sum" },
  },
  recap_counts: {
    columns: ["channel", "username", "kind", "name", "month", "total", "best"],
    key: 5,
    merge: { total: "sum", best: "max" },
  },
  recap_points: {
    columns: ["channel", "username", "month", "gained", "lost"],
    key: 3,
    merge: { gained: "sum", lost: "sum" },
  },
  recap_identities: {
    columns: ["twitch_user_id", "login"],
    key: 2,
    merge: {},
  },
};

function insertSql(table) {
  const { columns, key, merge } = TABLES[table];
  const values = columns
    .map((_column, index) => `json_extract(value, '$[${index}]')`)
    .join(", ");
  const updates = Object.entries(merge).map(([column, rule]) =>
    rule === "sum"
      ? `${column} = ${column} + excluded.${column}`
      : `${column} = MAX(${column}, excluded.${column})`,
  );
  return `INSERT INTO ${table} (${columns.join(", ")})
    SELECT ${values} FROM json_each(?) WHERE true
    ON CONFLICT (${columns.slice(0, key).join(", ")})
    DO ${updates.length ? `UPDATE SET ${updates.join(", ")}` : "NOTHING"}`;
}

const emptyBuffer = () =>
  Object.fromEntries(Object.keys(TABLES).map((table) => [table, new Map()]));

let recapDb = null;
let initPromise = null;
let flushTimer = null;
let buffer = emptyBuffer();
let queue = Promise.resolve();
let lastSavedAt = null;
let lastError = null;
let yearStartSaved = null;
const knownLogins = new Map();
// channel -> { db, isMain, batch } for connections whose point changes are tracked
const pointSources = new Map();

function add(table, row) {
  const { columns, key, merge } = TABLES[table];
  const rows = buffer[table];
  const id = JSON.stringify(row.slice(0, key));
  const existing = rows.get(id);
  if (!existing) {
    rows.set(id, row);
    return;
  }
  for (let index = key; index < columns.length; index++) {
    existing[index] =
      merge[columns[index]] === "sum"
        ? existing[index] + row[index]
        : Math.max(existing[index], row[index]);
  }
}

const clean = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

// Flushes, connection swaps and shutdown run one at a time.
function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

export async function initRecapDb(customPath = RECAP_DB_PATH) {
  if (recapDb) return recapDb;
  if (!initPromise) {
    initPromise = (async () => {
      fs.mkdirSync(path.dirname(customPath), { recursive: true });
      const db = await open({ filename: customPath, driver: sqlite3.Database });
      await db.exec(
        "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
      );
      await db.exec(SCHEMA);
      await db.run(
        "INSERT OR IGNORE INTO recap_meta (key, value) VALUES ('tracking_started_at', ?)",
        [String(Date.now())],
      );
      recapDb = db;
      if (process.env.NODE_ENV !== "test" && !flushTimer) {
        flushTimer = setInterval(() => {
          flushRecap().catch((error) =>
            console.error("[RECAP] Could not save, will retry:", error.message),
          );
        }, FLUSH_INTERVAL_MS);
        flushTimer.unref?.();
      }
      return db;
    })().finally(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

// --- Recorders ---

export function recordStreamDay({ channel, streamStartedAt, at = Date.now() }) {
  add("recap_stream_days", [clean(channel), streamDay(streamStartedAt, at)]);
}

// streamStartedAt is null unless Twitch confirmed that the channel is live.
export function recordMessage({
  channel,
  username,
  twitchUserId = null,
  isCommand = false,
  emotes = null,
  streamStartedAt = null,
  at = Date.now(),
}) {
  const login = clean(username);
  if (!login) return;
  const room = clean(channel);
  const time = recapTime(at);
  // recordCommandUse counts commands, because only the ones that worked count
  add("recap_user_days", [room, login, time.day, isCommand ? 0 : 1, 0]);
  if (!isCommand)
    add("recap_counts", [room, login, "hour", time.hour, time.month, 1, 1]);
  if (emotes) {
    for (const [emote, count] of emotes)
      add("recap_counts", [
        room,
        login,
        "emote",
        emote,
        time.month,
        count,
        count,
      ]);
  }
  if (streamStartedAt) {
    recordStreamDay({ channel, streamStartedAt, at });
    add("recap_watch_days", [room, login, streamDay(streamStartedAt, at)]);
  }
  if (twitchUserId && knownLogins.get(twitchUserId) !== login) {
    knownLogins.set(twitchUserId, login);
    add("recap_identities", [String(twitchUserId), login]);
  }
}

export function recordCount({
  channel,
  username,
  kind,
  name,
  amount = 1,
  at = Date.now(),
}) {
  const login = clean(username);
  const value = Math.floor(Number(amount) || 0);
  if (!login || !name || value === 0) return;
  add("recap_counts", [
    clean(channel),
    login,
    kind,
    String(name),
    recapTime(at).month,
    value,
    value,
  ]);
}

export function recordCommandUse({
  channel,
  username,
  command,
  at = Date.now(),
}) {
  const login = clean(username);
  const name = clean(command).split(/\s+/)[0];
  if (!login || !name) return;
  recordCount({ channel, username, kind: "command", name, at });
  add("recap_user_days", [clean(channel), login, recapTime(at).day, 0, 1]);
}

export function recordDuel({ channel, winner, loser }) {
  recordCount({ channel, username: winner, kind: "duel", name: loser });
  recordCount({ channel, username: loser, kind: "duel", name: winner });
  recordCount({ channel, username: winner, kind: "duel_won", name: loser });
}

// Placing a bet counts as a loss and getting it back as a gain. Taking the returned
// part off both sides leaves only what was really won or lost.
export function recordReturnedStake({
  channel,
  username,
  amount,
  at = Date.now(),
}) {
  const login = clean(username);
  const value = Math.floor(Number(amount) || 0);
  if (!login || value <= 0) return;
  add("recap_points", [
    clean(channel),
    login,
    recapTime(at).month,
    -value,
    -value,
  ]);
}

// --- Point changes ---
// Points change in about 80 places, so TEMP triggers on each channel's connection
// record them. TEMP objects live in memory, vanish with the connection, never reach an
// exported database, and record a shared balance under the channel that changed it.

export async function trackPointChanges({ channel, db, isMain = false }) {
  const schema = isMain ? "main" : "shared";
  await db.exec(`
    PRAGMA temp_store = MEMORY;
    CREATE TEMP TABLE recap_pending (username TEXT NOT NULL, delta INTEGER NOT NULL);
    CREATE TEMP TABLE recap_ready (batch INTEGER NOT NULL, username TEXT NOT NULL,
      gained INTEGER NOT NULL, lost INTEGER NOT NULL);
    CREATE TEMP TABLE recap_ignored (username TEXT NOT NULL);
    CREATE TEMP TRIGGER recap_points_updated AFTER UPDATE OF points ON ${schema}.users
    WHEN NEW.points <> OLD.points AND NOT EXISTS
      (SELECT 1 FROM recap_ignored WHERE username IN (NEW.username, '*'))
    BEGIN
      INSERT INTO recap_pending VALUES (NEW.username, NEW.points - OLD.points);
    END;
    CREATE TEMP TRIGGER recap_points_inserted AFTER INSERT ON ${schema}.users
    WHEN NEW.points <> 0 AND NOT EXISTS
      (SELECT 1 FROM recap_ignored WHERE username IN (NEW.username, '*'))
    BEGIN
      INSERT INTO recap_pending VALUES (NEW.username, NEW.points);
    END;
  `);
  pointSources.set(clean(channel), { db, isMain, batch: 0 });
}

// Balance corrections (admin edits, resets) are not points a user won or lost.
// Pass "*" to ignore every user while the change runs.
export async function ignorePointChanges(db, username, change) {
  const tracked = [...pointSources.values()].some((source) => source.db === db);
  if (!tracked) return change();
  const name = clean(username);
  await db.run("INSERT INTO recap_ignored VALUES (?)", [name]);
  try {
    return await change();
  } finally {
    await db.run(
      `DELETE FROM recap_ignored WHERE rowid =
         (SELECT rowid FROM recap_ignored WHERE username = ? LIMIT 1)`,
      [name],
    );
  }
}

async function collectPointChanges(channel, source) {
  const batch = source.batch + 1;
  try {
    // One exec call runs without other statements in between. BEGIN fails while the bot
    // has a transaction open, so changes that could still roll back are never counted.
    await source.db.exec(`
      BEGIN;
      DELETE FROM recap_ready WHERE batch < ${batch};
      INSERT INTO recap_ready
        SELECT ${batch}, username, SUM(MAX(delta, 0)), SUM(MAX(-delta, 0))
        FROM recap_pending GROUP BY username;
      DELETE FROM recap_pending;
      COMMIT;
    `);
  } catch (error) {
    if (/within a transaction/i.test(error.message)) return;
    await source.db.exec("ROLLBACK").catch(() => {});
    throw error;
  }
  source.batch = batch;
  const { month } = recapTime();
  const rows = await source.db.all(
    "SELECT username, gained, lost FROM recap_ready WHERE batch = ?",
    [batch],
  );
  for (const row of rows) {
    const login = clean(row.username);
    if (login) add("recap_points", [channel, login, month, row.gained, row.lost]);
  }
}

// Call before closing a tracked connection.
export function stopTrackingPointChanges(channel) {
  return enqueue(async () => {
    const name = clean(channel);
    const source = pointSources.get(name);
    if (!source) return;
    pointSources.delete(name);
    await collectPointChanges(name, source);
  });
}

async function saveYearStart(db) {
  const { year } = recapTime();
  if (yearStartSaved === year) return;
  const main = [...pointSources.values()].find((source) => source.isMain);
  if (!main) return;
  const key = `year_start_${year}`;
  if (!(await db.get("SELECT 1 FROM recap_meta WHERE key = ?", [key]))) {
    const rows = await main.db.all(
      "SELECT username, points, xp FROM users WHERE points <> 0 OR xp <> 0",
    );
    await db.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
        const chunk = rows
          .slice(i, i + ROWS_PER_STATEMENT)
          .map((row) => [clean(row.username), row.points || 0, row.xp || 0]);
        await db.run(
          `INSERT OR IGNORE INTO recap_year_start (year, username, points, xp)
           SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
             json_extract(value, '$[2]') FROM json_each(?)`,
          [year, JSON.stringify(chunk)],
        );
      }
      await db.run("INSERT INTO recap_meta (key, value) VALUES (?, ?)", [
        key,
        String(Date.now()),
      ]);
      await db.exec("COMMIT");
    } catch (error) {
      await db.exec("ROLLBACK").catch(() => {});
      throw error;
    }
    console.log(`* [RECAP] Saved ${rows.length} starting balances for ${year}.`);
  }
  yearStartSaved = year;
}

async function saveBuffer(db) {
  const batch = buffer;
  if (Object.values(batch).every((rows) => rows.size === 0)) return;
  buffer = emptyBuffer();
  try {
    await db.exec("BEGIN IMMEDIATE");
    for (const [table, rows] of Object.entries(batch)) {
      const values = [...rows.values()];
      for (let i = 0; i < values.length; i += ROWS_PER_STATEMENT) {
        await db.run(insertSql(table), [
          JSON.stringify(values.slice(i, i + ROWS_PER_STATEMENT)),
        ]);
      }
    }
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK").catch(() => {});
    // Keep the numbers for the next try, together with anything recorded meanwhile
    for (const [table, rows] of Object.entries(batch))
      for (const row of rows.values()) add(table, row);
    throw error;
  }
}

export function flushRecap() {
  return enqueue(async () => {
    try {
      for (const [channel, source] of pointSources)
        await collectPointChanges(channel, source);
      const db = await initRecapDb();
      await saveBuffer(db);
      await saveYearStart(db);
      lastSavedAt = Date.now();
      lastError = null;
    } catch (error) {
      lastError = error.message;
      throw error;
    }
  });
}

// Moves counts saved under a shortcut to its main command, once per channel.
// mainCommands maps each shortcut to the command it runs.
export function mergeCommandNames({ channel, mainCommands }) {
  return enqueue(async () => {
    const db = await initRecapDb();
    const room = clean(channel);
    const key = `shortcuts_merged_${room}`;
    if (await db.get("SELECT 1 FROM recap_meta WHERE key = ?", [key])) return;
    await db.exec("BEGIN IMMEDIATE");
    try {
      for (const [shortcut, command] of Object.entries(mainCommands)) {
        if (shortcut === command) continue;
        await db.run(
          `INSERT INTO recap_counts
           SELECT channel, username, kind, ?, month, total, best FROM recap_counts
           WHERE channel = ? AND kind = 'command' AND name = ?
           ON CONFLICT (channel, username, kind, name, month) DO UPDATE SET
             total = total + excluded.total, best = MAX(best, excluded.best)`,
          [command, room, shortcut],
        );
        await db.run(
          "DELETE FROM recap_counts WHERE channel = ? AND kind = 'command' AND name = ?",
          [room, shortcut],
        );
      }
      await db.run("INSERT INTO recap_meta (key, value) VALUES (?, ?)", [
        key,
        String(Date.now()),
      ]);
      await db.exec("COMMIT");
    } catch (error) {
      await db.exec("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

// How often each playsound was played on a channel since tracking started.
export async function getPlaysoundPlays(channel) {
  const db = await initRecapDb();
  const rows = await db.all(
    `SELECT name, SUM(total) AS plays FROM recap_counts
     WHERE channel = ? AND kind = 'playsound' GROUP BY name`,
    [clean(channel)],
  );
  return new Map(rows.map((row) => [row.name, row.plays]));
}

const STATUS_COUNTS = {
  command: ["commands", "differentCommands"],
  playsound: ["playsounds", "differentPlaysounds"],
  emote: ["emotes", "differentEmotes"],
  showemote: ["shownEmotes", "differentShownEmotes"],
};

export async function getRecapStatus() {
  const db = await initRecapDb();
  const { year, day } = recapTime();
  const range = [`${year}-01`, `${year}-13`];
  const channels = {};
  const entry = (channel) =>
    (channels[channel] ||= {
      trackingPoints: pointSources.has(channel),
      streamDays: 0,
      users: 0,
      messages: 0,
      ...Object.fromEntries(
        Object.values(STATUS_COUNTS).flatMap((names) =>
          names.map((name) => [name, 0]),
        ),
      ),
      pointsGained: 0,
      pointsLost: 0,
    });
  for (const channel of pointSources.keys()) entry(channel);
  for (const row of await db.all(
    `SELECT channel, COUNT(*) AS streamDays FROM recap_stream_days
     WHERE day >= ? AND day < ? GROUP BY channel`,
    range,
  ))
    entry(row.channel).streamDays = row.streamDays;
  for (const { channel, ...totals } of await db.all(
    `SELECT channel, COUNT(DISTINCT username) AS users, SUM(messages) AS messages
     FROM recap_user_days WHERE day >= ? AND day < ? GROUP BY channel`,
    range,
  ))
    Object.assign(entry(channel), totals);
  for (const row of await db.all(
    `SELECT channel, kind, SUM(total) AS total, COUNT(DISTINCT name) AS names
     FROM recap_counts WHERE month >= ? AND month < ? GROUP BY channel, kind`,
    range,
  )) {
    const [total, names] = STATUS_COUNTS[row.kind] || [];
    if (total)
      Object.assign(entry(row.channel), { [total]: row.total, [names]: row.names });
  }
  for (const { channel, ...totals } of await db.all(
    `SELECT channel, SUM(gained) AS pointsGained, SUM(lost) AS pointsLost
     FROM recap_points WHERE month >= ? AND month < ? GROUP BY channel`,
    range,
  ))
    Object.assign(entry(channel), totals);
  const started = await db.get(
    "SELECT value FROM recap_meta WHERE key = 'tracking_started_at'",
  );
  return {
    timezone: RECAP_TIMEZONE,
    today: day,
    year,
    trackingStartedAt: Number(started.value),
    yearStartSaved: yearStartSaved === year,
    lastSavedAt,
    lastError,
    channels,
  };
}

// Deletes everything counted for one channel, in every year. Account names and the
// shared starting balances stay, because other channels use them too.
export function resetRecap(channel) {
  return enqueue(async () => {
    const name = clean(channel);
    const db = await initRecapDb();
    // Pull in unsaved point changes first so they are deleted as well
    const source = pointSources.get(name);
    if (source) await collectPointChanges(name, source);
    const tables = Object.keys(TABLES).filter(
      (table) => TABLES[table].columns[0] === "channel",
    );
    await db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of tables)
        await db.run(`DELETE FROM ${table} WHERE channel = ?`, [name]);
      await db.run(
        `INSERT INTO recap_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [`reset_at_${name}`, String(Date.now())],
      );
      await db.exec("COMMIT");
    } catch (error) {
      await db.exec("ROLLBACK").catch(() => {});
      throw error;
    }
    for (const table of tables)
      for (const [id, row] of buffer[table])
        if (row[0] === name) buffer[table].delete(id);
  });
}

// A complete copy that is safe to download while the bot keeps writing.
export async function exportRecapDb(targetPath) {
  await flushRecap();
  await enqueue(async () => {
    const db = await initRecapDb();
    await db.run("VACUUM INTO ?", [targetPath]);
  });
}

export async function closeRecapDb() {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  try {
    await flushRecap();
  } finally {
    await enqueue(async () => {
      pointSources.clear();
      knownLogins.clear();
      yearStartSaved = null;
      buffer = emptyBuffer();
      if (recapDb) await recapDb.close();
      recapDb = null;
    });
  }
}
