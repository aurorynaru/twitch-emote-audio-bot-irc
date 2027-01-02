import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { ZipArchive } from 'archiver';
import multer from 'multer';
import AdmZip from 'adm-zip';
import { exec } from 'child_process';
import express from 'express';
import crypto from 'crypto';
import { parseTime } from './utils.js';
import dotenv from 'dotenv';
import { normalizeAudio } from './normalize_all_sounds.js';
import { RegExpMatcher, englishRecommendedTransformers, DataSet, pattern } from 'obscenity';
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export let sseClients = [];
let resolveCurrentChannelId = () => 'main';

// Fingerprint of the overlay files. Overlays reload themselves when it changes,
// so the streamer doesn't have to refresh the OBS browser source after updates.
const OVERLAY_FILES = ['overlay.html', 'script.js'].map(file => path.join(__dirname, 'public', file));

function computeOverlayVersion() {
  const hash = crypto.createHash('md5');
  for (const file of OVERLAY_FILES) {
    try {
      hash.update(fs.readFileSync(file));
    } catch (e) {
      // Missing file: leave it out of the fingerprint
    }
  }
  return hash.digest('hex').slice(0, 12);
}

let overlayVersion = computeOverlayVersion();

function overlayVersionPayload() {
  return `data: ${JSON.stringify({ type: 'overlay_version', version: overlayVersion })}\n\n`;
}

setInterval(() => {
  const newVersion = computeOverlayVersion();
  if (newVersion === overlayVersion) return;
  overlayVersion = newVersion;
  console.log(`Overlay files changed (version ${overlayVersion}), telling overlays to reload`);
  const payload = overlayVersionPayload();
  sseClients.forEach(client => client.res.write(payload));
}, 10000).unref();

let currentBannedWords = '';
let obscenityMatcher = null;

function createPattern(word) {
  const strings = [word];
  strings.raw = [word];
  return pattern(strings);
}

function getMatcher(globalConfig) {
  const wordsStr = globalConfig['banned_words_list'] || '';
  if (wordsStr !== currentBannedWords) {
    currentBannedWords = wordsStr;
    const words = wordsStr.split(',').map(w => w.trim().toLowerCase()).filter(w => w.length > 0);
    if (words.length === 0) {
      obscenityMatcher = null;
    } else {
      const datasetBuilder = new DataSet();
      for (const w of words) {
        datasetBuilder.addPhrase(phrase => phrase.addPattern(createPattern(w)));
      }
      obscenityMatcher = new RegExpMatcher({
        ...datasetBuilder.build(),
        ...englishRecommendedTransformers,
      });
    }
  }
  return obscenityMatcher;
}

export function setupRoutes(app, {
  getDb,
  globalConfig,
  customAliasesMap,
  commandConfigSchema,
  FISHING_ITEMS,
  FISHING_RARITIES,
  swapDatabase,
  clearOverlaySystem,
  resetEconomyDatabase,
  scheduledResets,
  loadItemsConfig,
  spamTimeouts,
  commandCooldowns,
  playsoundCooldowns,
  getCurrentChannelId,
  getCurrentDbPath,
  getSoundsDir,
  adjustRecentChannelUserPoints,
  getUserCommandLogs,
  getTwitchUserAvatar,
  clampExistingFishingDelays,
  commandLogsDbPath,
  checkpointCommandLogsDb,
  getRecapStatus,
  getPlaysoundPlays,
  exportRecapDb,
  withoutRecapPoints = (_username, change) => change(),
  getLevelCapStatus,
  thirdPartyEmotes,
  twitchEmoteUrls,
  channels = [],
  isStreamerLive,
  getPointStreams
}) {
  resolveCurrentChannelId = getCurrentChannelId || resolveCurrentChannelId;
  const getWatchBannerChannel = () =>
    (globalConfig['watch_banner_channel'] || 'admiralbulldog247').trim();
  const getPointStreamsPayload = () =>
    getPointStreams ? { pointStreams: getPointStreams(getWatchBannerChannel()) } : {};
  const validChannelIds = new Set(channels.flatMap(channel => [channel.id, channel.login]));

  const adminAuth = async (req, res, next) => {
    const password = process.env.ADMIN_PASSWORD;
    const user = process.env.ADMIN_USER;

    if (!password) {
      return res.status(401).send('Admin access disabled. Please set ADMIN_PASSWORD in your environment variables.');
    }

    const b64auth = (req.headers.authorization || '').split(' ')[1] || '';
    const [login, pwd] = Buffer.from(b64auth, 'base64').toString().split(':');

    if (login === user && pwd === password) {
      req.adminUser = { username: login, permissions: ["all"] };
      return next();
    }

    if (login && pwd) {
      try {
        const db = getDb();
        const subAdmin = await db.get('SELECT * FROM admin_users WHERE username = ?', [login]);
        if (subAdmin) {
          const hash = crypto.scryptSync(pwd, subAdmin.salt, 64).toString('hex');
          if (hash === subAdmin.password_hash) {
            req.adminUser = { username: login, permissions: JSON.parse(subAdmin.permissions || '[]') };
            return next();
          }
        }
      } catch (err) {
        console.error('Error checking sub-admin auth:', err);
      }
    }

    console.log(`[adminAuth] Failed auth for ${req.method} ${req.url} - login=${login} pwd=${pwd ? '***' : 'none'}`);
    res.set('WWW-Authenticate', 'Basic realm="Admin Panel"');
    res.status(401).send('Authentication required.');
  };

  app.get('/api/admin/channels', adminAuth, (req, res) => {
    res.json({ success: true, channels });
  });

  const requirePermission = (permission) => {
    return (req, res, next) => {
      if (req.adminUser.permissions.includes('all') || req.adminUser.permissions.includes(permission)) {
        return next();
      }
      return res.status(403).json({ success: false, error: 'Forbidden: Insufficient permissions' });
    };
  };

  const headAdminOnly = (req, res, next) => {
    if (req.adminUser.permissions.includes('all')) {
      return next();
    }
    return res.status(403).json({ success: false, error: 'Forbidden: Head admin only' });
  };

  const logAudit = async (admin_username, action_type, target_entity, old_value, new_value) => {
    try {
      const db = getDb();
      await db.run(
        'INSERT INTO audit_logs (admin_username, action_type, target_entity, old_value, new_value) VALUES (?, ?, ?, ?, ?)',
        [admin_username, action_type, `[${resolveCurrentChannelId()}] ${target_entity}`, old_value, new_value]
      );
    } catch (e) {
      console.error('Failed to write audit log:', e);
    }
  };

  // --- Admin User Management (Head Admin Only) ---
  app.get('/api/admin/me', adminAuth, (req, res) => {
    res.json({ success: true, user: req.adminUser });
  });

  app.get('/api/admin/audit', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const logs = await db.all('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 200');
      res.json({ success: true, logs });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  app.get('/api/admin/subadmins', adminAuth, headAdminOnly, async (req, res) => {
    try {
      const db = getDb();
      const admins = await db.all('SELECT username, permissions, created_at FROM admin_users');
      res.json({ success: true, admins: admins.map(a => ({ ...a, permissions: JSON.parse(a.permissions || '[]') })) });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  app.post('/api/admin/subadmins', adminAuth, headAdminOnly, express.json(), async (req, res) => {
    try {
      const { username, password, permissions } = req.body;
      if (!username || !password) return res.status(400).json({ success: false, error: 'Username and password required' });
      const db = getDb();
      const existing = await db.get('SELECT username FROM admin_users WHERE username = ?', [username]);
      if (existing) return res.status(400).json({ success: false, error: 'Username already exists' });
      
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(password, salt, 64).toString('hex');
      
      await db.run('INSERT INTO admin_users (username, password_hash, salt, permissions) VALUES (?, ?, ?, ?)', [
        username, hash, salt, JSON.stringify(permissions || [])
      ]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'create_subadmin', username, '', JSON.stringify(permissions || []));
      res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  app.put('/api/admin/subadmins/:username', adminAuth, headAdminOnly, express.json(), async (req, res) => {
    try {
      const { username } = req.params;
      const { password, permissions } = req.body;
      const db = getDb();
      const existing = await db.get('SELECT * FROM admin_users WHERE username = ?', [username]);
      if (!existing) return res.status(404).json({ success: false, error: 'User not found' });
      
      if (password && password.trim() !== '') {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.scryptSync(password, salt, 64).toString('hex');
        await db.run('UPDATE admin_users SET password_hash = ?, salt = ?, permissions = ? WHERE username = ?', [
          hash, salt, JSON.stringify(permissions || []), username
        ]);
      } else {
        await db.run('UPDATE admin_users SET permissions = ? WHERE username = ?', [
          JSON.stringify(permissions || []), username
        ]);
      }
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'update_subadmin', username, existing.permissions, JSON.stringify(permissions || []));
      res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  app.delete('/api/admin/subadmins/:username', adminAuth, headAdminOnly, async (req, res) => {
    try {
      const db = getDb();
      await db.run('DELETE FROM admin_users WHERE username = ?', [req.params.username]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'delete_subadmin', req.params.username, '', '');
      res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  const storage = multer.diskStorage({
    destination: function (req, file, cb) {
      cb(null, getSoundsDir())
    },
    filename: function (req, file, cb) {
      const originalExt = path.extname(file.originalname).toLowerCase();
      const baseName = path.basename(file.originalname, originalExt).toLowerCase().replace(/[^a-z0-9_-]/g, '');
      cb(null, baseName + originalExt);
    }
  });
  
  const upload = multer({
    storage: storage,
    fileFilter: (req, file, cb) => {
      const name = file.originalname.toLowerCase();
      if (!name.endsWith('.ogg') && !name.endsWith('.mp3') && !name.endsWith('.zip')) {
        return cb(null, false);
      }
      cb(null, true);
    }
  });

  const dbStorage = multer.diskStorage({
    destination: function (req, file, cb) {
      cb(null, path.join(__dirname, 'data'))
    },
    filename: function (req, file, cb) {
      cb(null, 'database_staging.sqlite');
    }
  });

  const dbUpload = multer({
    storage: dbStorage,
    fileFilter: (req, file, cb) => {
      const name = file.originalname.toLowerCase();
      if (!name.endsWith('.sqlite') && !name.endsWith('.db')) {
        return cb(null, false);
      }
      cb(null, true);
    }
  });

  app.get('/addsound', adminAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'addsound.html'));
  });

  app.get('/upload-database', adminAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'upload-database.html'));
  });

  app.post('/api/upload-sound', adminAuth, upload.array('soundFiles', 50), async (req, res) => {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded or files were not .ogg, .mp3, or .zip!' });
    }
    const finalFilenames = [];
    for (const file of req.files) {
      if (file.filename.endsWith('.zip')) {
        try {
          const zip = new AdmZip(file.path);
          const zipEntries = zip.getEntries();
          for (const zipEntry of zipEntries) {
             const name = zipEntry.entryName.toLowerCase();
             if (!zipEntry.isDirectory && (name.endsWith('.mp3') || name.endsWith('.ogg'))) {
                const outPath = path.join(getSoundsDir(), path.basename(zipEntry.entryName));
                fs.writeFileSync(outPath, zipEntry.getData());
                await normalizeAudio(outPath);
                finalFilenames.push(path.basename(zipEntry.entryName));
             }
          }
          fs.unlinkSync(file.path);
        } catch (e) {
          console.error("Failed to extract zip", e);
        }
      } else {
        await normalizeAudio(file.path);
        finalFilenames.push(file.filename);
      }
    }
    res.json({ success: true, filenames: finalFilenames });
  });

  app.post('/api/upload-database', adminAuth, dbUpload.single('database'), async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No valid database file uploaded!' });
    }
    try {
      if (swapDatabase) {
         await swapDatabase();
      }
      res.json({ success: true, message: 'Database successfully replaced and reloaded.' });
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false, error: 'Error swapping database: ' + e.message });
    }
  });

  app.get('/admin-dashboard', adminAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin-dashboard.html'));
  });

  app.get('/admin-dashboard.html', adminAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin-dashboard.html'));
  });

  app.get('/api/admin/config', adminAuth, (req, res) => {
    res.json({
      success: true,
      globalConfig,
      commandConfigSchema
    });
  });

  app.post('/api/admin/config', adminAuth, express.json(), async (req, res) => {
    try {
      const updates = req.body.updates;
      if (!Array.isArray(updates)) {
         return res.status(400).json({ success: false, error: 'Invalid payload' });
      }

      for (const update of updates) {
        if (!update.key) continue;
        const val = update.value == null ? '' : String(update.value);
        if (update.key === 'points_earning_mode' && !['legacy', 'passive'].includes(val)) {
          return res.status(400).json({ success: false, error: 'Point earning mode must be legacy or passive.' });
        }
        if (['reward_passive_sub', 'reward_passive_nonsub', 'reward_passive_interval_minutes'].includes(update.key)) {
          const parsedValue = Number(val);
          const minimum = update.key === 'reward_passive_interval_minutes' ? 1 : 0;
          if (!Number.isInteger(parsedValue) || parsedValue < minimum) {
            return res.status(400).json({ success: false, error: `${update.key} must be a whole number of at least ${minimum}.` });
          }
        }
        if (['min_playsound_pitch', 'max_playsound_pitch'].includes(update.key)) {
          const parsedValue = Number(val);
          if (val.trim() === '' || !Number.isFinite(parsedValue) || parsedValue < 0.25 || parsedValue > 4) {
            return res.status(400).json({ success: false, error: `${update.key} must be a number between 0.25 and 4.` });
          }
        }
      }

      const pitchUpdate = (key) => {
        const update = updates.find(u => u.key === key);
        const raw = update ? update.value : globalConfig[key];
        return raw == null || String(raw).trim() === '' ? NaN : Number(raw);
      };
      const newMinPitch = pitchUpdate('min_playsound_pitch');
      const newMaxPitch = pitchUpdate('max_playsound_pitch');
      if (Number.isFinite(newMinPitch) && Number.isFinite(newMaxPitch) && newMinPitch > newMaxPitch) {
        return res.status(400).json({ success: false, error: 'min_playsound_pitch cannot be greater than max_playsound_pitch.' });
      }

      const db = getDb();
      let fishingCapUpdated = false;
      for (const update of updates) {
        if (!update.key) continue;
        const val = update.value == null ? '' : String(update.value);
        const oldVal = globalConfig[update.key];
        if (String(oldVal || '') !== val) {
          await db.run('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?', [update.key, val, val]);
          globalConfig[update.key] = val;
          if (update.key === 'effect_cap_fishing_debuff_minutes') {
            fishingCapUpdated = true;
          }
          if (update.key !== 'banned_words_list') {
            await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'update_config', update.key, String(oldVal || ''), val);
          }
        }
      }

      if (fishingCapUpdated && typeof clampExistingFishingDelays === 'function') {
        await clampExistingFishingDelays(db, globalConfig);
      }

      broadcastConfig(globalConfig);
      res.json({ success: true });
    } catch (e) {
      console.error('Error updating config from dashboard:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get('/api/config/client_id', (req, res) => {
    res.json({ success: true, client_id: process.env.CLIENT_ID });
  });

  app.post('/api/auth/verify', express.json(), async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) return res.status(400).json({ success: false, error: 'No token provided' });
      
      const response = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { 'Authorization': `OAuth ${token}` }
      });
      const data = await response.json();
      
      if (!response.ok || !data.login) {
        return res.status(401).json({ success: false, error: 'Invalid token' });
      }
      
      res.json({ success: true, username: data.login, user_id: data.user_id });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/submissions', express.json(), async (req, res) => {
    try {
      const { token, type, content, answer } = req.body;
      if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

      const authRes = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { 'Authorization': `OAuth ${token}` }
      });
      const authData = await authRes.json();
      if (!authRes.ok || !authData.login) return res.status(401).json({ success: false, error: 'Invalid token' });

      const username = authData.login;
      const db = getDb();
      
      const matcher = getMatcher(globalConfig);
      if (matcher) {
        if (type === 'trivia') {
          if (matcher.hasMatch(content) || (answer && matcher.hasMatch(answer))) {
            return res.status(400).json({ success: false, error: 'Submission contains inappropriate language.' });
          }
        } else if (type === 'playsound') {
          const linkMatch = content.match(/^Link:\s*(.+)$/m);
          const link = linkMatch ? linkMatch[1] : '';
          const contentWithoutLink = content.replace(link, '');
          if (matcher.hasMatch(contentWithoutLink)) {
            return res.status(400).json({ success: false, error: 'Submission contains inappropriate language.' });
          }
        }
      }

      // We will store both playsounds and trivia in user_submissions initially for admin review
      const submissionContent = type === 'trivia' ? JSON.stringify({ question: content, answer }) : content;

      await db.run('INSERT INTO user_submissions (username, type, content) VALUES (?, ?, ?)', [username, type, submissionContent]);
      
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/user/submissions', express.json(), async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

      const authRes = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { 'Authorization': `OAuth ${token}` }
      });
      const authData = await authRes.json();
      if (!authRes.ok || !authData.login) return res.status(401).json({ success: false, error: 'Invalid token' });

      const db = getDb();
      const submissions = await db.all('SELECT * FROM user_submissions WHERE username = ? ORDER BY created_at DESC', [authData.login]);
      res.json({ success: true, submissions });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  const FEEDBACK_CATEGORIES = new Set(['bug', 'feature', 'balance', 'general']);
  const FEEDBACK_STATUSES = new Set(['open', 'reviewed', 'planned', 'resolved', 'dismissed']);
  const MAX_FEEDBACK_POINTS = 1_000_000;
  const feedbackRateLimits = new Map();
  const twitchTokenCache = new Map();

  async function resolveTwitchLoginFromToken(token) {
    if (!token) return null;
    const clean = String(token).trim();
    if (!clean) return null;
    const now = Date.now();
    const cached = twitchTokenCache.get(clean);
    if (cached && cached.expiresAt > now) {
      return cached.login;
    }
    try {
      const authRes = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { 'Authorization': `OAuth ${clean}` }
      });
      if (!authRes.ok) return null;
      const authData = await authRes.json();
      if (!authData || !authData.login) return null;
      const login = String(authData.login).toLowerCase();
      if (twitchTokenCache.size > 500) {
        twitchTokenCache.clear();
      }
      twitchTokenCache.set(clean, { login, expiresAt: now + 60_000 });
      return login;
    } catch {
      return null;
    }
  }

  async function ensureFeedbackTables(db) {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        is_anonymous INTEGER NOT NULL DEFAULT 0,
        category TEXT NOT NULL DEFAULT 'general',
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        admin_note TEXT DEFAULT '',
        reviewer TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_feedback_votes (
        feedback_id INTEGER NOT NULL,
        username TEXT NOT NULL,
        vote INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (feedback_id, username)
      )
    `);
    try {
      await db.exec(`ALTER TABLE user_feedback_votes ADD COLUMN vote INTEGER NOT NULL DEFAULT 1`);
    } catch {}
    try {
      await db.exec(`ALTER TABLE user_feedback ADD COLUMN points_awarded INTEGER NOT NULL DEFAULT 0`);
    } catch {}
  }

  app.get('/api/feedback', async (req, res) => {
    try {
      const db = getDb();
      await ensureFeedbackTables(db);
      const authHeader = req.headers['authorization'] || '';
      const headerToken = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : (req.headers['x-twitch-token'] ? String(req.headers['x-twitch-token']).trim() : '');
      const viewerLogin = headerToken ? await resolveTwitchLoginFromToken(headerToken) : null;

      const rows = await db.all(`
        SELECT
          f.id,
          f.username,
          f.is_anonymous,
          f.category,
          f.title,
          f.message,
          f.status,
          f.admin_note,
          f.points_awarded,
          f.created_at,
          f.updated_at,
          COALESCE(SUM(v.vote), 0) AS score,
          COALESCE(SUM(CASE WHEN v.vote = 1 THEN 1 ELSE 0 END), 0) AS upvotes,
          COALESCE(SUM(CASE WHEN v.vote = -1 THEN 1 ELSE 0 END), 0) AS downvotes
        FROM user_feedback f
        LEFT JOIN user_feedback_votes v ON v.feedback_id = f.id
        GROUP BY f.id
        ORDER BY score DESC, f.created_at DESC
      `);

      const userVotesMap = new Map();
      if (viewerLogin) {
        const votes = await db.all(
          'SELECT feedback_id, vote FROM user_feedback_votes WHERE username = ?',
          [viewerLogin]
        );
        for (const v of votes) {
          userVotesMap.set(v.feedback_id, Number(v.vote) === -1 ? -1 : 1);
        }
      }

      const items = rows.map(row => {
        const isAnon = Number(row.is_anonymous) === 1;
        const userVote = userVotesMap.get(row.id) || 0;
        const isOwn = viewerLogin ? String(row.username || '').toLowerCase() === viewerLogin : false;
        return {
          id: row.id,
          author: isAnon ? 'Anonymous' : row.username,
          is_anonymous: isAnon,
          is_own: isOwn,
          category: row.category || 'general',
          title: row.title,
          message: row.message,
          status: row.status || 'open',
          admin_note: row.admin_note || '',
          // A matching jump in someone's balance could reveal an anonymous author
          points_awarded: isAnon && !isOwn ? 0 : Number(row.points_awarded) || 0,
          score: Number(row.score) || 0,
          upvotes: Number(row.upvotes) || 0,
          downvotes: Number(row.downvotes) || 0,
          user_vote: userVote,
          has_voted: userVote === 1,
          created_at: row.created_at,
          updated_at: row.updated_at,
        };
      });

      const emotes = {};
      const candidateTokens = new Set();
      for (const item of items) {
        for (const field of [item.title, item.message, item.admin_note]) {
          if (!field) continue;
          for (const raw of String(field).split(/\s+/)) {
            if (!raw) continue;
            candidateTokens.add(raw);
            const stripped = raw.replace(/^[^A-Za-z0-9_]+|[^A-Za-z0-9_]+$/g, '');
            if (stripped && stripped !== raw) candidateTokens.add(stripped);
          }
        }
      }

      const missingTokens = [];
      for (const token of candidateTokens) {
        const tp = thirdPartyEmotes && thirdPartyEmotes.get(token);
        const tw = twitchEmoteUrls && twitchEmoteUrls.get(token);
        if (tp && tp.url) {
          emotes[token] = tp.url;
        } else if (tw) {
          emotes[token] = tw;
        } else {
          missingTokens.push(token);
        }
      }

      if (db && missingTokens.length > 0) {
        const chunkSize = 200;
        for (let i = 0; i < missingTokens.length; i += chunkSize) {
          const chunk = missingTokens.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(',');
          const rows = await db.all(
            `SELECT emote, emote_url FROM emote_stats WHERE emote IN (${placeholders}) AND emote_url IS NOT NULL AND emote_url != ''`,
            chunk
          );
          for (const r of rows) {
            if (r.emote && r.emote_url && !emotes[r.emote]) {
              emotes[r.emote] = r.emote_url;
            }
          }
        }
      }

      res.json({ success: true, items, emotes });
    } catch (e) {
      console.error('Error in GET /api/feedback:', e);
      res.status(500).json({ success: false, error: 'Failed to load feedback' });
    }
  });

  app.post('/api/feedback', express.json(), async (req, res) => {
    try {
      const { token, category, title, message, is_anonymous } = req.body || {};
      const login = await resolveTwitchLoginFromToken(token);
      if (!login) {
        return res.status(401).json({ success: false, error: 'Please log in with Twitch to submit feedback.' });
      }

      const cleanCat = String(category || 'general').trim().toLowerCase();
      if (!FEEDBACK_CATEGORIES.has(cleanCat)) {
        return res.status(400).json({ success: false, error: 'Invalid category.' });
      }

      const cleanTitle = String(title || '').trim();
      const cleanMessage = String(message || '').trim();
      if (!cleanTitle || cleanTitle.length > 120) {
        return res.status(400).json({ success: false, error: 'Title must be between 1 and 120 characters.' });
      }
      if (!cleanMessage || cleanMessage.length > 1500) {
        return res.status(400).json({ success: false, error: 'Details must be between 1 and 1500 characters.' });
      }

      const matcher = getMatcher(globalConfig);
      if (matcher && (matcher.hasMatch(cleanTitle) || matcher.hasMatch(cleanMessage))) {
        return res.status(400).json({ success: false, error: 'Feedback contains banned or inappropriate words.' });
      }

      const now = Date.now();
      const history = (feedbackRateLimits.get(login) || []).filter(ts => now - ts < 3600_000);
      if (history.length > 0 && now - history[history.length - 1] < 60_000) {
        return res.status(429).json({ success: false, error: 'Please wait a minute before submitting another feedback post.' });
      }
      if (history.length >= 5) {
        return res.status(429).json({ success: false, error: 'Hourly feedback limit reached (5 per hour).' });
      }

      const db = getDb();
      await ensureFeedbackTables(db);
      const isAnonInt = is_anonymous ? 1 : 0;
      const result = await db.run(
        'INSERT INTO user_feedback (username, is_anonymous, category, title, message, status) VALUES (?, ?, ?, ?, ?, ?)',
        [login, isAnonInt, cleanCat, cleanTitle, cleanMessage, 'open']
      );
      const insertedId = result.lastID;
      await db.run(
        'INSERT OR IGNORE INTO user_feedback_votes (feedback_id, username, vote) VALUES (?, ?, 1)',
        [insertedId, login]
      );

      history.push(now);
      feedbackRateLimits.set(login, history);

      res.json({
        success: true,
        item: {
          id: insertedId,
          author: isAnonInt ? 'Anonymous' : login,
          is_anonymous: Boolean(isAnonInt),
          is_own: true,
          category: cleanCat,
          title: cleanTitle,
          message: cleanMessage,
          status: 'open',
          admin_note: '',
          score: 1,
          upvotes: 1,
          downvotes: 0,
          user_vote: 1,
          has_voted: true,
          created_at: new Date().toISOString(),
        }
      });
    } catch (e) {
      console.error('Error in POST /api/feedback:', e);
      res.status(500).json({ success: false, error: 'Failed to submit feedback.' });
    }
  });

  app.post('/api/feedback/:id/vote', express.json(), async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid feedback ID.' });
      }
      const { token, vote } = req.body || {};
      const desiredVote = Number(vote) === -1 ? -1 : 1;
      const login = await resolveTwitchLoginFromToken(token);
      if (!login) {
        return res.status(401).json({ success: false, error: 'Please log in with Twitch to vote.' });
      }

      const db = getDb();
      await ensureFeedbackTables(db);
      const exists = await db.get('SELECT id FROM user_feedback WHERE id = ?', [id]);
      if (!exists) {
        return res.status(404).json({ success: false, error: 'Feedback not found.' });
      }

      const existingVote = await db.get(
        'SELECT vote FROM user_feedback_votes WHERE feedback_id = ? AND username = ?',
        [id, login]
      );
      let nextUserVote = 0;
      if (existingVote && Number(existingVote.vote) === desiredVote) {
        await db.run(
          'DELETE FROM user_feedback_votes WHERE feedback_id = ? AND username = ?',
          [id, login]
        );
        nextUserVote = 0;
      } else if (existingVote) {
        await db.run(
          'UPDATE user_feedback_votes SET vote = ? WHERE feedback_id = ? AND username = ?',
          [desiredVote, id, login]
        );
        nextUserVote = desiredVote;
      } else {
        await db.run(
          'INSERT INTO user_feedback_votes (feedback_id, username, vote) VALUES (?, ?, ?)',
          [id, login, desiredVote]
        );
        nextUserVote = desiredVote;
      }

      const countRow = await db.get(
        `SELECT
          COALESCE(SUM(vote), 0) AS score,
          COALESCE(SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END), 0) AS upvotes,
          COALESCE(SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END), 0) AS downvotes
        FROM user_feedback_votes WHERE feedback_id = ?`,
        [id]
      );
      res.json({
        success: true,
        id,
        score: Number(countRow?.score) || 0,
        upvotes: Number(countRow?.upvotes) || 0,
        downvotes: Number(countRow?.downvotes) || 0,
        user_vote: nextUserVote,
        has_voted: nextUserVote === 1,
      });
    } catch (e) {
      console.error('Error in POST /api/feedback/:id/vote:', e);
      res.status(500).json({ success: false, error: 'Failed to update vote.' });
    }
  });

  app.get('/api/admin/feedback', adminAuth, requirePermission('tab-feedback'), async (req, res) => {
    try {
      const db = getDb();
      await ensureFeedbackTables(db);
      const rows = await db.all(`
        SELECT
          f.*,
          COALESCE(SUM(v.vote), 0) AS score,
          COALESCE(SUM(CASE WHEN v.vote = 1 THEN 1 ELSE 0 END), 0) AS upvotes,
          COALESCE(SUM(CASE WHEN v.vote = -1 THEN 1 ELSE 0 END), 0) AS downvotes
        FROM user_feedback f
        LEFT JOIN user_feedback_votes v ON v.feedback_id = f.id
        GROUP BY f.id
        ORDER BY f.created_at DESC
      `);
      res.json({
        success: true,
        items: rows.map(r => ({
          ...r,
          is_anonymous: Number(r.is_anonymous) === 1,
          score: Number(r.score) || 0,
          upvotes: Number(r.upvotes) || 0,
          downvotes: Number(r.downvotes) || 0,
        }))
      });
    } catch (e) {
      console.error('Error in GET /api/admin/feedback:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.patch('/api/admin/feedback/:id', adminAuth, requirePermission('tab-feedback'), express.json(), async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid feedback ID' });
      }
      const db = getDb();
      await ensureFeedbackTables(db);
      const existing = await db.get('SELECT * FROM user_feedback WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Feedback not found' });
      }

      const nextStatus = req.body.status !== undefined ? String(req.body.status).trim().toLowerCase() : existing.status;
      if (!FEEDBACK_STATUSES.has(nextStatus)) {
        return res.status(400).json({ success: false, error: 'Invalid status' });
      }
      const nextNote = req.body.admin_note !== undefined ? String(req.body.admin_note).trim().slice(0, 1000) : (existing.admin_note || '');
      const reviewer = req.adminUser ? req.adminUser.username : 'Admin';

      await db.run(
        'UPDATE user_feedback SET status = ?, admin_note = ?, reviewer = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [nextStatus, nextNote, reviewer, id]
      );
      await logAudit(
        reviewer,
        'UPDATE_FEEDBACK',
        `feedback #${id}`,
        `${existing.status}`,
        `${nextStatus}${nextNote ? ` (note: ${nextNote.slice(0, 80)})` : ''}`
      );
      res.json({ success: true });
    } catch (e) {
      console.error('Error in PATCH /api/admin/feedback/:id:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/admin/feedback/:id/points', adminAuth, requirePermission('tab-feedback'), express.json(), async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid feedback ID' });
      }
      const amount = Number(req.body.amount);
      if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_FEEDBACK_POINTS) {
        return res.status(400).json({ success: false, error: `Enter a whole number from 1 to ${MAX_FEEDBACK_POINTS.toLocaleString('en-US')}.` });
      }
      const alreadyAwarded = Number(req.body.already_awarded);
      if (!Number.isInteger(alreadyAwarded) || alreadyAwarded < 0) {
        return res.status(400).json({ success: false, error: 'Missing the points already given. Refresh and try again.' });
      }

      const db = getDb();
      await ensureFeedbackTables(db);
      const existing = await db.get('SELECT username FROM user_feedback WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Feedback not found' });
      }

      // Only the first of two identical requests (a double click, or two admins) matches
      const claimed = await db.run(
        'UPDATE user_feedback SET points_awarded = points_awarded + ? WHERE id = ? AND points_awarded = ?',
        [amount, id, alreadyAwarded]
      );
      if (!claimed.changes) {
        return res.status(409).json({ success: false, error: 'This post was just given points. Refresh to see the new total.' });
      }

      const login = String(existing.username).toLowerCase();
      try {
        await withoutRecapPoints(login, () =>
          db.run(
            `INSERT INTO users (username, points) VALUES (?, ?)
             ON CONFLICT(username) DO UPDATE SET points = points + excluded.points`,
            [login, amount]
          )
        );
      } catch (e) {
        await db.run('UPDATE user_feedback SET points_awarded = points_awarded - ? WHERE id = ?', [amount, id]);
        throw e;
      }

      const total = alreadyAwarded + amount;
      await logAudit(
        req.adminUser ? req.adminUser.username : 'Admin',
        'AWARD_FEEDBACK_POINTS',
        `feedback #${id} (${login})`,
        String(alreadyAwarded),
        String(total)
      );
      res.json({ success: true, points_awarded: total });
    } catch (e) {
      console.error('Error in POST /api/admin/feedback/:id/points:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.delete('/api/admin/feedback/:id', adminAuth, requirePermission('tab-feedback'), async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid feedback ID' });
      }
      const db = getDb();
      await ensureFeedbackTables(db);
      const existing = await db.get('SELECT * FROM user_feedback WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Feedback not found' });
      }
      await db.run('DELETE FROM user_feedback_votes WHERE feedback_id = ?', [id]);
      await db.run('DELETE FROM user_feedback WHERE id = ?', [id]);
      await logAudit(
        req.adminUser ? req.adminUser.username : 'Admin',
        'DELETE_FEEDBACK',
        `feedback #${id}`,
        existing.title,
        'deleted'
      );
      res.json({ success: true });
    } catch (e) {
      console.error('Error in DELETE /api/admin/feedback/:id:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get('/api/admin/submissions', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const status = req.query.status || 'pending';
      const order = 'DESC';
      const submissions = await db.all(`SELECT * FROM user_submissions WHERE status = ? ORDER BY created_at ${order}`, [status]);
      res.json({ success: true, submissions });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get('/api/categories/:type', async (req, res) => {
    try {
      const type = req.params.type;
      const db = getDb();
      const categories = await db.all('SELECT name FROM categories WHERE type = ?', [type]);
      res.json({ success: true, categories: categories.map(c => c.name) });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.put('/api/admin/submissions/:id', adminAuth, express.json(), async (req, res) => {
    try {
      const id = req.params.id;
      const { content } = req.body;
      const db = getDb();
      const sub = await db.get('SELECT * FROM user_submissions WHERE id = ?', [id]);
      if (!sub) return res.status(404).json({ success: false, error: 'Not found' });
      await db.run('UPDATE user_submissions SET content = ? WHERE id = ?', [content, id]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'edit_submission', 'Submission ID: ' + id, sub.content, content);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/admin/submissions/:id/review', adminAuth, express.json(), async (req, res) => {
    try {
      const { status, action } = req.body;
      const finalStatus = status || (action === 'approve' ? 'approved' : 'rejected');
      const id = req.params.id;
      const db = getDb();
      const reviewer = req.adminUser ? req.adminUser.username : 'admin';
      
      const sub = await db.get('SELECT * FROM user_submissions WHERE id = ?', [id]);
      if (!sub) return res.status(404).json({ success: false, error: 'Not found' });

      await db.run('UPDATE user_submissions SET status = ?, reviewer = ? WHERE id = ?', [finalStatus, reviewer, id]);
      await logAudit(reviewer, 'review_submission', `Submission ID: ${id} (${sub.type})`, sub.status, finalStatus);

      if (finalStatus === 'approved') {
        if (sub.type === 'trivia') {
          let q = '';
          let a = sub.answer;
          let h = null;
          let cats = [];

          try {
            const parsed = JSON.parse(sub.content);
            q = parsed.question;
            h = parsed.hint || null;
            if (parsed.answer) a = parsed.answer;
            if (parsed.categories) cats = parsed.categories;

            // Handle buggy older double-encoded JSON submissions
            try {
              const inner = JSON.parse(parsed.question);
              if (inner.question) q = inner.question;
              if (inner.hint) h = inner.hint || null;
              if (inner.categories) cats = inner.categories || [];
            } catch (e) {}
          } catch (e) {
            q = sub.content;
          }

          cats = cats.map(c => typeof c === 'string' ? c.toLowerCase() : c);
          const catsStr = JSON.stringify(cats);
          await db.run('INSERT INTO trivia_questions (question, answer, hint, submitter, categories, submission_id) VALUES (?, ?, ?, ?, ?, ?)', [q, a, h, sub.username, catsStr, id]);
          
          for (const c of cats) {
            await db.run('INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)', [c, 'trivia']);
          }
        } else if (sub.type === 'playsound') {
          // Playsounds will be added manually via the addsound endpoint.
          // Save metadata
          let nameMatch = sub.content.match(/^Command Name:\s*!playsound\s+(.+)$/m);
          let linkMatch = sub.content.match(/^Link:\s*(.+)$/m);
          let descMatch = sub.content.match(/^Description:\s*([\s\S]*?)(?:\nCategories:|$)/m);
          let catsMatch = sub.content.match(/^Categories:\s*(.+)$/m);
          
          let name = nameMatch ? nameMatch[1].trim() : `playsound_${Date.now()}`;
          let link = linkMatch ? linkMatch[1].trim() : '';
          let desc = descMatch ? descMatch[1].trim() : '';
          let cats = catsMatch ? catsMatch[1].split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : [];
          
          if (action === 'approve') {
            if (!link) return res.status(400).json({ success: false, error: 'No link found in submission.' });
            
            const linkLower = link.toLowerCase();
            if (!linkLower.includes('nuuls.com')) {
              return res.status(400).json({ success: false, error: 'Only nuuls.com links are allowed.' });
            }
            if (!linkLower.endsWith('.mp3') && !linkLower.endsWith('.ogg')) {
              return res.status(400).json({ success: false, error: 'The link must end with .mp3 or .ogg' });
            }
            
            const ext = linkLower.endsWith('.ogg') ? '.ogg' : '.mp3';
            const filePath = path.join(getSoundsDir(), `${name}${ext}`);
            
            try {
              const response = await fetch(link);
              if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
              
              const fileStream = fs.createWriteStream(filePath);
              await new Promise((resolve, reject) => {
                 Readable.fromWeb(response.body).pipe(fileStream)
                   .on('finish', resolve)
                   .on('error', reject);
              });
              
              await normalizeAudio(filePath);
            } catch (err) {
              return res.status(500).json({ success: false, error: `Failed to download audio file: ${err.message}` });
            }
          }
          
          await db.run('INSERT INTO playsounds_metadata (name, description, submitter, categories, submission_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET description = ?, submitter = ?, categories = ?, submission_id = ?', 
            [name, desc, sub.username, JSON.stringify(cats), id, desc, sub.username, JSON.stringify(cats), id]);
            
          for (const c of cats) {
            await db.run('INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)', [c, 'playsound']);
          }
        }
      }
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });


  app.get('/api/admin/custom-commands', adminAuth, (req, res) => {
    const commands = [];
    for (const [cmd, details] of customAliasesMap.entries()) {
      commands.push({ 
        command: cmd, 
        cost: details.cost, 
        action: details.action,
        auto_interval_minutes: details.auto_interval_minutes,
        auto_min_messages: details.auto_min_messages,
        auto_run_online: details.auto_run_online,
        auto_run_offline: details.auto_run_offline,
        cooldown: parseInt(globalConfig[`cmd_${cmd}_cooldown`], 10) || 0,
        globalCooldown: parseInt(globalConfig[`cmd_${cmd}_global_chat_cooldown`], 10) || 0
      });
    }
    res.json({ success: true, commands });
  });

  app.post('/api/admin/custom-commands', adminAuth, express.json(), async (req, res) => {
    try {
      const { 
        command, 
        cost, 
        action, 
        cooldown, 
        globalCooldown,
        auto_interval_minutes = 0,
        auto_min_messages = 0,
        auto_run_online = true,
        auto_run_offline = false
      } = req.body;
      if (!command || !command.startsWith('!')) return res.status(400).json({ success: false, error: 'Command must start with !' });
      const c = parseInt(cost, 10) || 0;
      const cd = parseInt(cooldown, 10) || 0;
      const gcd = parseInt(globalCooldown, 10) || 0;
      
      const interval = parseInt(auto_interval_minutes, 10) || 0;
      const minMessages = parseInt(auto_min_messages, 10) || 0;
      const runOnline = auto_run_online ? 1 : 0;
      const runOffline = auto_run_offline ? 1 : 0;

      const db = getDb();
      await db.run(
        `INSERT INTO custom_aliases (command, cost, action, auto_interval_minutes, auto_min_messages, auto_run_online, auto_run_offline) 
         VALUES (?, ?, ?, ?, ?, ?, ?) 
         ON CONFLICT(command) DO UPDATE SET cost = ?, action = ?, auto_interval_minutes = ?, auto_min_messages = ?, auto_run_online = ?, auto_run_offline = ?`, 
        [command, c, action, interval, minMessages, runOnline, runOffline, c, action, interval, minMessages, runOnline, runOffline]
      );
      
      const cdKey = `cmd_${command}_cooldown`;
      const gcdKey = `cmd_${command}_global_chat_cooldown`;
      
      await db.run('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?', [cdKey, cd, cd]);
      await db.run('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?', [gcdKey, gcd, gcd]);
      
      globalConfig[cdKey] = cd;
      globalConfig[gcdKey] = gcd;
      
      const oldCmd = customAliasesMap.get(command);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'update_command', command, JSON.stringify(oldCmd || {}), JSON.stringify({cost: c, action, cooldown: cd, globalCooldown: gcd}));
      
      customAliasesMap.set(command, { 
        cost: c, 
        action,
        auto_interval_minutes: interval,
        auto_min_messages: minMessages,
        auto_run_online: runOnline,
        auto_run_offline: runOffline
      });
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.delete('/api/admin/custom-commands/:cmd', adminAuth, async (req, res) => {
    try {
      const command = req.params.cmd;
      const db = getDb();
      await db.run('DELETE FROM custom_aliases WHERE command = ?', [command]);
      
      const cdKey = `cmd_${command}_cooldown`;
      const gcdKey = `cmd_${command}_global_chat_cooldown`;
      await db.run('DELETE FROM app_config WHERE key = ? OR key = ?', [cdKey, gcdKey]);
      delete globalConfig[cdKey];
      delete globalConfig[gcdKey];

      const oldCmd = customAliasesMap.get(command);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'delete_command', command, JSON.stringify(oldCmd || {}), '');
      customAliasesMap.delete(command);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/admin/users/points', adminAuth, express.json(), async (req, res) => {
    try {
      const { username, points } = req.body;
      if (!username || points === undefined) return res.status(400).json({ success: false, error: 'Invalid input' });
      const db = getDb();
      const login = username.toLowerCase();
      await withoutRecapPoints(login, () =>
        db.run('UPDATE users SET points = ? WHERE username = ?', [parseInt(points, 10), login])
      );
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/admin/items', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const items = await db.all('SELECT * FROM items');
      res.json({ success: true, items });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/admin/items', adminAuth, express.json(), async (req, res) => {
    try {
      let { originalName, name, rarity, description, effectType, effectValue, effectDurationMinutes, isGlobal, uses, autoConsume, isPercentage, maxGambleLimit } = req.body;
      if (!name || name.trim() === '') return res.status(400).json({ success: false, error: 'Name is required' });
      name = name.trim();
      
      const db = getDb();
      
      if (originalName && originalName !== name) {
        await db.run('DELETE FROM items WHERE name COLLATE NOCASE = ?', [originalName]);
        
        // Safely migrate the renamed item in user inventories, merging quantities if necessary
        await db.run(`
          INSERT INTO user_inventory (username, item_name, quantity)
          SELECT username, ?, quantity FROM user_inventory WHERE item_name COLLATE NOCASE = ? AND item_name != ?
          ON CONFLICT(username, item_name) DO UPDATE SET quantity = user_inventory.quantity + excluded.quantity
        `, [name, originalName, name]);
        await db.run('DELETE FROM user_inventory WHERE item_name COLLATE NOCASE = ? AND item_name != ?', [originalName, name]);
      }

      await db.run(`
        INSERT INTO items (name, rarity, description, effectType, effectValue, effectDurationMinutes, isGlobal, uses, autoConsume, isPercentage, maxGambleLimit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET 
          rarity=excluded.rarity, description=excluded.description, effectType=excluded.effectType,
          effectValue=excluded.effectValue, effectDurationMinutes=excluded.effectDurationMinutes,
          isGlobal=excluded.isGlobal, uses=excluded.uses, autoConsume=excluded.autoConsume,
          isPercentage=excluded.isPercentage, maxGambleLimit=excluded.maxGambleLimit
      `, [
        name, rarity, description, effectType, parseFloat(effectValue) || 0,
        parseInt(effectDurationMinutes) || 0, isGlobal ? 1 : 0, parseInt(uses) || 1, autoConsume ? 1 : 0,
        isPercentage ? 1 : 0, parseInt(maxGambleLimit) || 0
      ]);
      
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', originalName ? 'update_item' : 'create_item', name, originalName || '', JSON.stringify({rarity, description, effectType, effectValue, effectDurationMinutes, isGlobal, uses, autoConsume, isPercentage, maxGambleLimit}));
      
      if (loadItemsConfig) await loadItemsConfig();
      res.json({ success: true, message: 'Item saved.' });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.delete('/api/admin/items/:name', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      await db.run('DELETE FROM items WHERE name COLLATE NOCASE = ?', [req.params.name]);
      await db.run('DELETE FROM user_inventory WHERE item_name COLLATE NOCASE = ?', [req.params.name]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'delete_item', req.params.name, '', '');
      if (loadItemsConfig) await loadItemsConfig();
      res.json({ success: true, message: 'Item deleted.' });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/admin/masspointsadd', adminAuth, express.json(), async (req, res) => {
    try {
      const { amount, timeStr } = req.body;
      const parsedAmount = parseInt(amount, 10);
      if (isNaN(parsedAmount) || parsedAmount <= 0) return res.status(400).json({ success: false, error: 'Invalid amount' });
      const durationMs = parseTime(timeStr || '5m');
      const threshold = Date.now() - durationMs;
      await withoutRecapPoints('*', () => adjustRecentChannelUserPoints(parsedAmount, threshold));
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'mass_points_add', `active_users_past_${timeStr}`, '', String(parsedAmount));
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/admin/masspointssub', adminAuth, express.json(), async (req, res) => {
    try {
      const { amount, timeStr } = req.body;
      const parsedAmount = parseInt(amount, 10);
      if (isNaN(parsedAmount) || parsedAmount <= 0) return res.status(400).json({ success: false, error: 'Invalid amount' });
      const durationMs = parseTime(timeStr || '5m');
      const threshold = Date.now() - durationMs;
      await withoutRecapPoints('*', () => adjustRecentChannelUserPoints(-parsedAmount, threshold));
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'mass_points_sub', `active_users_past_${timeStr}`, '', String(parsedAmount));
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/admin/actions/clear', adminAuth, async (req, res) => {
    if (clearOverlaySystem) {
      clearOverlaySystem();
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'clear_overlay', 'system', '', '');
      res.json({ success: true });
    } else {
      res.status(500).json({ success: false, error: 'clearOverlaySystem not available' });
    }
  });

  app.post('/api/admin/actions/reset-database', adminAuth, headAdminOnly, express.json(), async (req, res) => {
    try {
      if (!req.body || req.body.confirmation !== 'RESET') {
        return res.status(400).json({ success: false, error: 'Confirmation required. Send { confirmation: "RESET" }.' });
      }
      if (!resetEconomyDatabase) {
        return res.status(500).json({ success: false, error: 'resetEconomyDatabase not available' });
      }
      const includeRecap = req.body.includeRecap === true;
      await resetEconomyDatabase({ includeRecap });
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'reset_database', resolveCurrentChannelId(), '', 'points, xp, user_inventory, active_effects, user_modifiers, pending_fish, level_cap_milestones' + (includeRecap ? ', recap data' : '') + ' reset');
      res.json({ success: true, message: 'All user points, levels, and items have been reset.' });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get('/api/admin/actions/scheduled-reset', adminAuth, (req, res) => {
    if (!scheduledResets) return res.status(503).json({ success: false, error: 'Scheduled resets are not available' });
    res.json({ success: true, ...scheduledResets.get(resolveCurrentChannelId()) });
  });

  app.post('/api/admin/actions/scheduled-reset', adminAuth, headAdminOnly, express.json(), async (req, res) => {
    try {
      const { confirmation, at, includeRecap } = req.body || {};
      if (confirmation !== 'RESET') {
        return res.status(400).json({ success: false, error: 'Confirmation required. Send { confirmation: "RESET" }.' });
      }
      const channelId = resolveCurrentChannelId();
      scheduledResets.set(channelId, { at, includeRecap: includeRecap === true, createdBy: req.adminUser.username });
      await logAudit(req.adminUser.username, 'schedule_reset', channelId, '', new Date(at).toISOString() + (includeRecap === true ? ' (with recap data)' : ''));
      res.json({ success: true, ...scheduledResets.get(channelId) });
    } catch (e) {
      res.status(e instanceof RangeError ? 400 : 500).json({ success: false, error: e.message });
    }
  });

  app.delete('/api/admin/actions/scheduled-reset', adminAuth, headAdminOnly, async (req, res) => {
    try {
      const channelId = resolveCurrentChannelId();
      const { next } = scheduledResets.get(channelId);
      scheduledResets.cancel(channelId);
      await logAudit(req.adminUser.username, 'cancel_scheduled_reset', channelId, next ? new Date(next.at).toISOString() : '', '');
      res.json({ success: true, ...scheduledResets.get(channelId) });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // Admin Playsound Management
  app.put('/api/admin/playsounds/:name', adminAuth, express.json(), async (req, res) => {
    try {
      const db = getDb();
      const { description, categories } = req.body;
      const catsJson = JSON.stringify(categories || []);
      const nameOnly = req.params.name.replace(/\.(mp3|ogg)$/i, '');
      
      const exists = await db.get('SELECT name FROM playsounds_metadata WHERE name = ?', [nameOnly]);
      if (exists) {
        await db.run('UPDATE playsounds_metadata SET description = ?, categories = ? WHERE name = ?', [description, catsJson, nameOnly]);
      } else {
        await db.run('INSERT INTO playsounds_metadata (name, description, categories) VALUES (?, ?, ?)', [nameOnly, description, catsJson]);
      }
      
      if (categories && Array.isArray(categories)) {
        for (const c of categories) {
          await db.run('INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)', [c.toLowerCase(), 'playsound']);
        }
      }
      
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', exists ? 'update_playsound' : 'create_playsound', nameOnly, exists ? JSON.stringify(exists) : '', JSON.stringify({description, categories}));
      
      res.json({ success: true, message: 'Playsound updated successfully.' });
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.delete('/api/admin/playsounds/:name', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const filename = req.params.name;
      const oggPath = path.join(getSoundsDir(), filename + '.ogg');
      const mp3Path = path.join(getSoundsDir(), filename + '.mp3');
      
      let deleted = false;
      if (fs.existsSync(oggPath)) { fs.unlinkSync(oggPath); deleted = true; }
      if (fs.existsSync(mp3Path)) { fs.unlinkSync(mp3Path); deleted = true; }

      await db.run('DELETE FROM playsounds_metadata WHERE name = ?', [filename]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'delete_playsound', filename, '', '');
      
      if (deleted) {
        res.json({ success: true, message: `Playsound ${filename} deleted.` });
      } else {
        res.status(404).json({ success: false, error: 'Playsound file not found, but metadata was removed.' });
      }
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // Admin Trivia Management
  app.get('/api/admin/trivia', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const triviaRows = await db.all('SELECT * FROM trivia_questions');
      const trivia = triviaRows.map(row => {
        let cats = [];
        try { cats = JSON.parse(row.categories || '[]'); } catch (e) {}
        return {
          id: row.id,
          question: row.question,
          answer: row.answer,
          hint: row.hint,
          submitter: row.submitter,
          categories: cats
        };
      });
      res.json({ success: true, trivia });
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.put('/api/admin/trivia/:id', adminAuth, express.json(), async (req, res) => {
    try {
      const id = req.params.id;
      const { question, answer, hint, categories } = req.body;
      const db = getDb();
      
      const catsStr = JSON.stringify(categories || []);
      await db.run('UPDATE trivia_questions SET question = ?, answer = ?, hint = ?, categories = ? WHERE id = ?', 
        [question, answer, hint || '', catsStr, id]);
        
      for (const c of (categories || [])) {
        await db.run('INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)', [c, 'trivia']);
      }
      
      res.json({ success: true, message: 'Trivia updated successfully.' });
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.delete('/api/admin/trivia/:id', adminAuth, async (req, res) => {
    try {
      const id = req.params.id;
      const db = getDb();
      await db.run('DELETE FROM trivia_questions WHERE id = ?', [id]);
      res.json({ success: true, message: 'Trivia deleted successfully.' });
    } catch (e) {
      console.error(e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get('/api/admin/users', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const users = await db.all('SELECT username FROM users ORDER BY username ASC');
      res.json({ success: true, users: users.map(u => u.username) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/admin/user-details/:username', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      const username = req.params.username.toLowerCase();
      const userRow = await db.get('SELECT points, xp FROM users WHERE username = ?', [username]);
      if (!userRow) return res.status(404).json({ success: false, error: 'User not found' });
      
      const levelBase = parseInt(globalConfig['level_base_cost'] || '200', 10);
      const level = Math.floor(Math.sqrt((userRow.xp || 0) / levelBase)) + 1;
      
      const inventory = await db.all('SELECT item_name, quantity FROM user_inventory WHERE username = ? AND quantity > 0', [username]);
      const now = Date.now();
      const activeEffects = await db.all('SELECT * FROM active_effects WHERE target_user = ? AND (expires_at > ? OR uses_left > 0)', [username, now]);
      const modifiers = await db.all('SELECT * FROM user_modifiers WHERE username = ?', [username]);
      
      let spamTimeout = null;
      if (spamTimeouts && spamTimeouts.has(username)) {
        const t = spamTimeouts.get(username);
        if (t > now) {
          spamTimeout = t;
        } else {
          spamTimeouts.delete(username);
        }
      }
      
      res.json({ success: true, points: userRow.points, xp: userRow.xp || 0, level, inventory, activeEffects, modifiers, spamTimeout });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.delete('/api/admin/users/:username/effect/:id', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      await db.run('DELETE FROM active_effects WHERE target_user = ? AND id = ?', [req.params.username.toLowerCase(), req.params.id]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'delete_user_effect', req.params.username, req.params.id, '');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.delete('/api/admin/users/:username/modifier/:modifier', adminAuth, async (req, res) => {
    try {
      const db = getDb();
      await db.run('DELETE FROM user_modifiers WHERE username = ? AND modifier = ?', [req.params.username.toLowerCase(), req.params.modifier]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'delete_user_modifier', req.params.username, req.params.modifier, '');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/admin/users/xp', adminAuth, express.json(), async (req, res) => {
    try {
      const { username, xp } = req.body;
      if (!username || xp === undefined) return res.status(400).json({ success: false, error: 'Invalid input' });
      const db = getDb();
      await db.run('UPDATE users SET xp = ? WHERE username = ?', [parseInt(xp, 10), username.toLowerCase()]);
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'set_user_xp', username, '', String(xp));
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/admin/users/inventory', adminAuth, express.json(), async (req, res) => {
    try {
      const { username, itemName, quantityChange } = req.body;
      if (!username || !itemName || quantityChange === undefined) return res.status(400).json({ success: false, error: 'Invalid input' });
      const db = getDb();
      const uname = username.toLowerCase();
      const item = itemName.toLowerCase();
      
      const currentItem = await db.get('SELECT item_name, quantity FROM user_inventory WHERE username = ? AND item_name COLLATE NOCASE = ?', [uname, item]);
      const currentQty = currentItem ? currentItem.quantity : 0;
      const dbItemName = currentItem ? currentItem.item_name : itemName; // Use existing casing or the one provided
      const newQty = Math.max(0, currentQty + parseInt(quantityChange, 10));
      
      if (currentItem) {
        if (newQty > 0) {
          await db.run('UPDATE user_inventory SET quantity = ? WHERE username = ? AND item_name = ?', [newQty, uname, dbItemName]);
        } else {
          await db.run('DELETE FROM user_inventory WHERE username = ? AND item_name = ?', [uname, dbItemName]);
        }
      } else if (newQty > 0) {
        await db.run('INSERT INTO user_inventory (username, item_name, quantity) VALUES (?, ?, ?)', [uname, dbItemName, newQty]);
      }
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'update_user_inventory', username, `${dbItemName}: ${currentQty}`, `${dbItemName}: ${newQty}`);
      res.json({ success: true, newQuantity: newQty });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/admin/playsounds', adminAuth, (req, res) => {
    try {
      const dir = getSoundsDir();
      if (!fs.existsSync(dir)) return res.json({ success: true, sounds: [] });
      const files = fs.readdirSync(dir);
      const sounds = files.map(f => f.split('.')[0]).filter((v, i, a) => a.indexOf(v) === i);
      res.json({ success: true, sounds });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.delete('/api/admin/playsounds/:name', adminAuth, (req, res) => {
    try {
      const filename = req.params.name.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
      const oggPath = path.join(getSoundsDir(), filename + '.ogg');
      const mp3Path = path.join(getSoundsDir(), filename + '.mp3');
      
      let deleted = false;
      if (fs.existsSync(oggPath)) { fs.unlinkSync(oggPath); deleted = true; }
      if (fs.existsSync(mp3Path)) { fs.unlinkSync(mp3Path); deleted = true; }
      
      if (deleted) res.json({ success: true });
      else res.json({ success: false, error: 'Sound not found' });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/admin/commands/disable', adminAuth, express.json(), async (req, res) => {
    try {
      const { command, durationMs } = req.body;
      if (!command) return res.status(400).json({ success: false, error: 'Command required' });
      
      const val = durationMs > 0 ? (Date.now() + durationMs).toString() : 'forever';
      const key = `cmd_${command}_disabled_until`;
      
      const db = getDb();
      await db.run('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?', [key, val, val]);
      globalConfig[key] = val;
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'disable_command', command, '', val);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/admin/commands/enable', adminAuth, express.json(), async (req, res) => {
    try {
      const { command } = req.body;
      if (!command) return res.status(400).json({ success: false, error: 'Command required' });
      
      const key = `cmd_${command}_disabled_until`;
      
      const db = getDb();
      await db.run('DELETE FROM app_config WHERE key = ?', [key]);
      delete globalConfig[key];
      await logAudit(req.adminUser ? req.adminUser.username : 'admin', 'enable_command', command, 'disabled', 'enabled');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/admin/commands/disabled', adminAuth, (req, res) => {
    try {
      const disabled = [];
      for (const [key, val] of Object.entries(globalConfig)) {
        if (key.startsWith('cmd_') && key.endsWith('_disabled_until')) {
          const cmd = key.replace('cmd_', '').replace('_disabled_until', '');
          if (val === 'forever') {
            disabled.push(cmd);
          } else if (!isNaN(val) && parseInt(val, 10) > Date.now()) {
            disabled.push(cmd);
          }
        }
      }
      res.json({ success: true, disabled });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/config', (req, res) => {
    res.json({
      durationMs: parseInt(globalConfig['cmd_!showemote_duration']) || parseInt(process.env.EMOTE_DURATION_MS) || 5000,
      sizePx: parseInt(globalConfig['cmd_!showemote_size']) || parseInt(process.env.EMOTE_SIZE_PX) || 150
    });
  });

  app.get('/api/economy-rates', async (req, res) => {
    let levelCap = null;
    if (getLevelCapStatus) {
      try {
        levelCap = await getLevelCapStatus();
      } catch (e) {
        levelCap = null;
      }
    }
    res.json({
      level_base_cost: parseInt(globalConfig['level_base_cost'] || '200', 10),
      points_to_xp_rate: parseFloat(globalConfig['points_to_xp_rate'] || '1'),
      leg_bonus_rate: parseFloat(globalConfig['leg_bonus_rate'] || '0.01'),
      rare_bonus_rate: parseFloat(globalConfig['rare_bonus_rate'] || '0.05'),
      lvl_bonus_rate: parseFloat(globalConfig['lvl_bonus_rate'] || '0.001'),
      levelCap
    });
  });

  const registerOverlayStream = (req, res, explicitChannelId = null) => {
    const channelId = explicitChannelId || resolveCurrentChannelId();
    if (!validChannelIds.has(channelId)) {
      return res.status(404).json({ success: false, error: `Unknown channel: ${channelId}` });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const client = { res, channelId };
    sseClients.push(client);
    const countForChannel = () => sseClients.filter(entry => entry.channelId === channelId).length;
    console.log(`[OVERLAY] Connected (${channelId}) from ${req.ip} via ${req.originalUrl} [${req.get('user-agent') || 'unknown'}] - ${countForChannel()} open`);
    res.write(overlayVersionPayload());
    req.on('close', () => {
      sseClients = sseClients.filter(entry => entry !== client);
      console.log(`[OVERLAY] Disconnected (${channelId}) from ${req.ip} - ${countForChannel()} open`);
    });
  };

  app.get('/api/stream-emotes', (req, res) => registerOverlayStream(req, res));
  app.get('/api/stream-emotes/:channelId', (req, res) => registerOverlayStream(req, res, req.params.channelId));

  app.get('/overlay', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'overlay.html'));
  });

  app.get('/overlay/:channelId', (req, res) => {
    if (!validChannelIds.has(req.params.channelId)) {
      return res.status(404).send('Unknown channel');
    }
    res.sendFile(path.join(__dirname, 'public', 'overlay.html'));
  });

  app.get('/api/force-reset-tokens', (req, res) => {
    const tokenPath = path.join(__dirname, 'data', 'tokens.json');
    if (fs.existsSync(tokenPath)) {
      fs.unlinkSync(tokenPath);
      res.send('tokens.json deleted! Restarting bot to fetch new tokens from AUTH_CODE...');
      setTimeout(() => process.exit(1), 1000);
    } else {
      res.send('tokens.json not found. The bot will naturally use your AUTH_CODE on its next startup.');
    }
  });


  app.get('/api/dashboard/commands', async (req, res) => {
    try {
      const isLive = await isStreamerLive();
      const isOffline = !isLive;

      const defaultSettingsFallback = {
        '!showemote': { cost: 0, duration: parseInt(process.env.EMOTE_DURATION_MS) || 5000, size: parseInt(process.env.EMOTE_SIZE_PX) || 150, cooldown: 0 },
        '!playsound': { cost: parseInt(process.env.DEFAULT_PLAYSOUND_COST) || 0, cooldown: 0 },
        '!global': { cooldown: parseInt(process.env.COMMAND_COOLDOWN) || 1000 }
      };

      const defaultCommands = Object.keys(commandConfigSchema).map(cmd => {
        const disabledRaw = globalConfig[`cmd_${cmd}_disabled_until`];
        const isDisabled = disabledRaw === 'forever' || (!isNaN(parseInt(disabledRaw)) && Date.now() < parseInt(disabledRaw));
        
          let commandSettings = commandConfigSchema[cmd].reduce((acc, setting) => {
             let val = globalConfig[`cmd_${cmd}_${setting}`];
             
             if (setting === 'cooldown' && isOffline) {
               let offlineVal = globalConfig[`cmd_${cmd}_offline_cooldown`];
               if (offlineVal !== undefined && offlineVal !== '') val = offlineVal;
             }

             if (val === undefined) {
               if (defaultSettingsFallback[cmd] && defaultSettingsFallback[cmd][setting] !== undefined) {
                 val = defaultSettingsFallback[cmd][setting];
               } else {
                 val = 0;
               }
             }
             acc[setting] = val;
             return acc;
          }, {});
          
          let globalCdVal = globalConfig[`cmd_${cmd}_global_chat_cooldown`];
          if (isOffline) {
             let offlineGlobalCdVal = globalConfig[`cmd_${cmd}_offline_global_chat_cooldown`];
             if (offlineGlobalCdVal !== undefined && offlineGlobalCdVal !== '') globalCdVal = offlineGlobalCdVal;
          }
          if (globalCdVal !== undefined && globalCdVal !== '') {
            commandSettings['global_chat_cooldown'] = globalCdVal;
          }

          return {
            command: cmd,
            isDisabled: isDisabled,
            isSubOnly: globalConfig[`cmd_${cmd}_sub_only`] === 'true',
            isOfflineOnly: globalConfig[`cmd_${cmd}_offline_only`] === 'true',
            settings: commandSettings
          };
      });

      const customCommands = [];
      customAliasesMap.forEach((data, cmd) => {
        const disabledRaw = globalConfig[`cmd_${cmd}_disabled_until`];
        const isDisabled = disabledRaw === 'forever' || (!isNaN(parseInt(disabledRaw)) && Date.now() < parseInt(disabledRaw));
        
        let cmdCdVal = globalConfig[`cmd_${cmd}_cooldown`];
        if (isOffline) {
          let offlineCdVal = globalConfig[`cmd_${cmd}_offline_cooldown`];
          if (offlineCdVal !== undefined && offlineCdVal !== '') cmdCdVal = offlineCdVal;
        }

        let globalCdVal = globalConfig[`cmd_${cmd}_global_chat_cooldown`];
        if (isOffline) {
          let offlineGlobalCdVal = globalConfig[`cmd_${cmd}_offline_global_chat_cooldown`];
          if (offlineGlobalCdVal !== undefined && offlineGlobalCdVal !== '') globalCdVal = offlineGlobalCdVal;
        }

        customCommands.push({
          command: cmd,
          action: data.action,
          cost: data.cost,
          cooldown: cmdCdVal || 0,
          global_chat_cooldown: globalCdVal || 0,
          isDisabled: isDisabled,
          isSubOnly: globalConfig[`cmd_${cmd}_sub_only`] === 'true',
          isOfflineOnly: globalConfig[`cmd_${cmd}_offline_only`] === 'true'
        });
      });

      // Per-command whitelist (cmd_<command>_allowed_users), covering every command
      // including ones not in commandConfigSchema
      const allowedUsers = {};
      for (const [key, raw] of Object.entries(globalConfig)) {
        const match = key.match(/^cmd_(.+)_allowed_users$/);
        if (!match || !raw) continue;
        const users = String(raw)
          .split(',')
          .map(u => u.trim().replace(/^@/, ''))
          .filter(Boolean);
        if (users.length > 0) allowedUsers[match[1]] = users;
      }

      res.json({ success: true, defaultCommands, customCommands, allowedUsers });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/sounds', async (req, res) => {
    try {
      const db = getDb();
      const metadata = await db.all('SELECT name, categories FROM playsounds_metadata');
      const metaMap = {};
      for (const row of metadata) {
        metaMap[row.name] = row;
      }

      // The list still works without play counts
      const plays = getPlaysoundPlays
        ? await getPlaysoundPlays().catch(error => {
            console.error('Could not load playsound play counts:', error.message);
            return null;
          })
        : null;

      const soundsDir = getSoundsDir();
      let sounds = [];
      if (fs.existsSync(soundsDir)) {
        const files = fs.readdirSync(soundsDir).filter(f => f.endsWith('.mp3') || f.endsWith('.ogg'));
        sounds = files.map(f => {
          const stats = fs.statSync(path.join(soundsDir, f));
          const nameOnly = f.split('.').slice(0, -1).join('.');
          const cost = globalConfig[`cost_playsound_${nameOnly}`];
          const cooldown = globalConfig[`cooldown_playsound_${nameOnly}`];
          
          let categories = ['Uncategorized'];
          if (metaMap[nameOnly] && metaMap[nameOnly].categories) {
            try {
              const parsed = JSON.parse(metaMap[nameOnly].categories);
              if (Array.isArray(parsed) && parsed.length > 0) {
                categories = parsed;
              }
            } catch(e) {}
          }

          return { 
            filename: f, 
            uploadedAt: stats.mtimeMs, 
            customCost: cost, 
            customCooldown: cooldown,
            categories,
            ...(plays && { plays: plays.get(nameOnly) || 0 })
          };
        });
      }
      res.json({ success: true, sounds });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/cooldowns', (req, res) => {
    try {
      res.json({
        success: true,
        cooldowns: {
          command: commandCooldowns ? Object.fromEntries(commandCooldowns) : {},
          playsound: playsoundCooldowns ? Object.fromEntries(playsoundCooldowns) : {}
        },
        ...getPointStreamsPayload()
      });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/config', (req, res) => {
    try {
      res.json({
        success: true,
        rewards: {
          sub: parseInt(globalConfig['reward_sub'] || '5000', 10),
          bits: parseInt(globalConfig['reward_bits'] || '10', 10),
          giftsub: parseInt(globalConfig['reward_giftsub'] || '5000', 10),
          giftsub_scaling: parseInt(globalConfig['reward_giftsub_scaling'] || '10', 10),
          giftsub_cap: parseInt(globalConfig['reward_giftsub_cap'] || '100000', 10),
          active_action_bonus_cap: parseInt(globalConfig['active_action_bonus_cap'] || '5000', 10),
          watchstreak: parseInt(globalConfig['reward_watchstreak'] || '1000', 10),
          watchstreak_scaling: parseInt(globalConfig['reward_watchstreak_scaling'] || '20', 10),
          watchstreak_cap: parseInt(globalConfig['reward_watchstreak_cap'] || '100000', 10),
          raffle_min: parseInt(globalConfig['reward_raffle_min'] || '1500', 10),
          raffle_max: parseInt(globalConfig['reward_raffle_max'] || '25000', 10),
          multiraffle_min: parseInt(globalConfig['reward_multiraffle_min'] || '3', 10),
          multiraffle_max: parseInt(globalConfig['reward_multiraffle_max'] || '12', 10),
          chat_cooldown: parseInt(globalConfig['reward_chat_cooldown'] || '25', 10),
          chat_sub: parseInt(globalConfig['reward_chat_sub'] || '750', 10),
          chat_nonsub: parseInt(globalConfig['reward_chat_nonsub'] || '500', 10)
        },
        watchBanner: {
          enabled: globalConfig['watch_banner_enabled'] !== 'false',
          channel: getWatchBannerChannel(),
          intervalMinutes: parseInt(globalConfig['watch_banner_interval_minutes'] || globalConfig['reward_passive_interval_minutes'] || '10', 10),
          nonsubPoints: parseInt(globalConfig['watch_banner_nonsub_points'] || globalConfig['reward_passive_nonsub'] || '60', 10),
          subPoints: parseInt(globalConfig['watch_banner_sub_points'] || globalConfig['reward_passive_sub'] || '300', 10),
          chatNote: globalConfig['watch_banner_chat_bonus_note'] !== undefined
            ? globalConfig['watch_banner_chat_bonus_note']
            : 'Chat at least once during the stream so your sub badge is verified for the higher subscriber rate.'
        },
        ...getPointStreamsPayload(),
        builtInAliases: customAliasesMap ? Object.fromEntries(customAliasesMap) : {},
        cooldowns: {
          command: commandCooldowns ? Object.fromEntries(commandCooldowns) : {},
          playsound: playsoundCooldowns ? Object.fromEntries(playsoundCooldowns) : {}
        },
        // Same defaults as !playsound in app.js
        playsoundPitch: {
          min: Number.isFinite(parseFloat(globalConfig['min_playsound_pitch'])) ? parseFloat(globalConfig['min_playsound_pitch']) : 0.5,
          max: Number.isFinite(parseFloat(globalConfig['max_playsound_pitch'])) ? parseFloat(globalConfig['max_playsound_pitch']) : 2.0
        },
        emoteModifiers: ['wide', 'cursed', 'flipx', 'flipy', 'bounce', 'leave', 'arrive', 'jam', 'rainbow', 'hyper'].reduce((acc, mod) => {
          const disabledRaw = globalConfig[`disabled_mod_${mod}`];
          acc[mod] = {
            cost: parseInt(globalConfig[`mod_${mod}_cost`] || '0', 10),
            isDisabled: disabledRaw === 'true' || (!isNaN(parseInt(disabledRaw)) && Date.now() < parseInt(disabledRaw))
          };
          return acc;
        }, {})
      });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/stats', async (req, res) => {
    try {
      const db = getDb();
      if (!db) return res.status(503).json({ success: false, error: 'Database not ready' });
      const userStatsRaw = await db.all('SELECT u.xp, u.points, s.*, u.username FROM users u LEFT JOIN user_stats s ON u.username = s.username');
      const levelBase = parseInt(globalConfig['level_base_cost'] || '200', 10);
      const userStats = userStatsRaw.map(u => {
        u.level = Math.floor(Math.sqrt((u.xp || 0) / levelBase)) + 1;
        
        // Ensure stats default to 0 and are integers
        u.points = Math.floor(u.points || 0);
        u.duels_played = Math.floor(u.duels_played || 0);
        u.duels_won = Math.floor(u.duels_won || 0);
        u.duels_lost = Math.floor(u.duels_lost || 0);
        u.duels_points_won = Math.floor(u.duels_points_won || 0);
        u.duels_points_lost = Math.floor(u.duels_points_lost || 0);
        u.raffles_joined = Math.floor(u.raffles_joined || 0);
        u.raffles_won = Math.floor(u.raffles_won || 0);
        u.raffles_points_won = Math.floor(u.raffles_points_won || 0);
        u.gamble_played = Math.floor(u.gamble_played || 0);
        u.gamble_won = Math.floor(u.gamble_won || 0);
        u.gamble_lost = Math.floor(u.gamble_lost || 0);
        u.gamble_points_won = Math.floor(u.gamble_points_won || 0);
        u.gamble_points_lost = Math.floor(u.gamble_points_lost || 0);
        u.bets_played = Math.floor(u.bets_played || 0);
        u.bets_won = Math.floor(u.bets_won || 0);
        u.bets_lost = Math.floor(u.bets_lost || 0);
        u.bets_points_bet = Math.floor(u.bets_points_bet || 0);
        u.bets_points_won = Math.floor(u.bets_points_won || 0);
        u.bets_points_lost = Math.floor(u.bets_points_lost || 0);
        u.chatwar_spent = Math.floor(u.chatwar_spent || 0);
        u.chatwar_lost = Math.floor(u.chatwar_lost || 0);

        return u;
      });
      // emote_stats holds both chatwar stats and chat usage counts (!emotecount)
      const resolveEmoteUrl = (row) =>
        row.emote_url ||
        (thirdPartyEmotes && thirdPartyEmotes.get(row.emote)?.url) ||
        (twitchEmoteUrls && twitchEmoteUrls.get(row.emote)) ||
        null;

      const emoteStatsRaw = await db.all('SELECT * FROM emote_stats WHERE chatwar_battles > 0');
      const emoteStats = emoteStatsRaw.map(row => ({
        ...row,
        url: resolveEmoteUrl(row),
      }));

      const emoteUsageRaw = await db.all(
        'SELECT emote, COALESCE(usage_count, 0) AS usage_count, emote_url FROM emote_stats WHERE usage_count > 0 ORDER BY usage_count DESC'
      );
      const emoteUsageStats = emoteUsageRaw.map(row => ({
        emote: row.emote,
        usage_count: row.usage_count,
        url: resolveEmoteUrl(row),
      }));

      res.json({ success: true, userStats, emoteStats, emoteUsageStats });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/items', (req, res) => {
    try {
      const mappedItems = {};
      for (const [rarity, list] of Object.entries(FISHING_ITEMS)) {
        mappedItems[rarity] = list.map(item => ({
          ...item,
          name: item.originalName
        }));
      }
      res.json({ success: true, items: mappedItems, rarities: FISHING_RARITIES });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/inventory', async (req, res) => {
    try {
      const db = getDb();
      if (!db) return res.status(503).json({ success: false, error: 'Database not ready' });
      const inventory = await db.all('SELECT * FROM user_inventory WHERE quantity > 0');
      const now = Date.now();
      const activeEffects = await db.all('SELECT * FROM active_effects WHERE expires_at > ? OR uses_left > 0', [now]);
      const userModifiers = await db.all('SELECT * FROM user_modifiers WHERE value > 0');
      const pendingFish = await db.all('SELECT * FROM pending_fish');
      
      const nowMs = Date.now();
      const spamProtectedUsers = {};
      if (spamTimeouts) {
        for (const [user, timeout] of spamTimeouts.entries()) {
          if (timeout > nowMs) {
            spamProtectedUsers[user] = timeout;
          }
        }
      }

      res.json({ success: true, inventory, activeEffects, userModifiers, pendingFish, spamProtectedUsers });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/dashboard/emotes', async (req, res) => {
    try {
      const seen = new Map();
      const inferProvider = (url) => {
        const s = String(url || '');
        if (s.includes('7tv.app')) return '7tv';
        if (s.includes('frankerfacez')) return 'ffz';
        if (s.includes('betterttv')) return 'bttv';
        return 'twitch';
      };

      if (thirdPartyEmotes) {
        for (const [name, data] of thirdPartyEmotes.entries()) {
          if (name && data && data.url && !seen.has(name)) {
            seen.set(name, { name, url: data.url, provider: inferProvider(data.url) });
          }
        }
      }
      if (twitchEmoteUrls) {
        for (const [name, url] of twitchEmoteUrls.entries()) {
          if (name && url && !seen.has(name)) {
            seen.set(name, { name, url, provider: 'twitch' });
          }
        }
      }

      const db = getDb();
      if (db) {
        try {
          const rows = await db.all(
            "SELECT emote, emote_url FROM emote_stats WHERE emote_url IS NOT NULL AND emote_url != '' ORDER BY usage_count DESC LIMIT 500"
          );
          for (const r of rows) {
            if (r.emote && r.emote_url && !seen.has(r.emote)) {
              seen.set(r.emote, { name: r.emote, url: r.emote_url, provider: inferProvider(r.emote_url) });
            }
          }
        } catch {}
      }

      res.set('Cache-Control', 'public, max-age=1800');
      res.json({ success: true, emotes: Array.from(seen.values()) });
    } catch (err) {
      console.error('Error in /api/dashboard/emotes:', err);
      res.status(500).json({ success: false, error: 'Failed to load emotes' });
    }
  });

  app.get('/api/dashboard/user-avatar/:username', async (req, res) => {
    try {
      const username = String(req.params.username || '').trim().toLowerCase();
      if (!username || !/^[a-z0-9_]{1,30}$/.test(username)) {
        return res.status(400).json({ success: false, error: 'Invalid username' });
      }
      if (!getTwitchUserAvatar) {
        return res.json({ success: true, username, avatarUrl: null });
      }
      const avatarUrl = await getTwitchUserAvatar(username);
      res.set('Cache-Control', 'public, max-age=3600');
      res.json({ success: true, username, avatarUrl: avatarUrl || null });
    } catch (err) {
      console.error('Error in /api/dashboard/user-avatar:', err);
      res.status(500).json({ success: false, error: 'Failed to load user avatar' });
    }
  });

  app.get('/api/dashboard/user-item-hits/:username', async (req, res) => {
    try {
      const username = String(req.params.username || '').trim().toLowerCase();
      if (!username) {
        return res.status(400).json({ success: false, error: 'Username is required' });
      }
      const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 100));
      const db = getDb();
      await db.exec(`
        CREATE TABLE IF NOT EXISTS item_usage_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          caster TEXT NOT NULL,
          target TEXT NOT NULL,
          item_name TEXT NOT NULL,
          effect_type TEXT NOT NULL,
          quantity INTEGER NOT NULL DEFAULT 1,
          summary TEXT DEFAULT '',
          created_at INTEGER NOT NULL
        )
      `);
      const hits = await db.all(
        'SELECT id, caster, target, item_name, effect_type, quantity, summary, created_at FROM item_usage_logs WHERE target = ? ORDER BY created_at DESC LIMIT ?',
        [username, limit]
      );
      res.json({ success: true, hits });
    } catch (e) {
      console.error('Error in /api/dashboard/user-item-hits:', e);
      res.status(500).json({ success: false, error: 'Failed to load item usage history' });
    }
  });

  app.get('/api/dashboard/user-logs/:username', async (req, res) => {
    try {
      if (!getUserCommandLogs) {
        return res.json({ success: true, logs: [], emotes: {} });
      }
      const username = (req.params.username || '').trim();
      if (!username) {
        return res.status(400).json({ success: false, error: 'Username is required' });
      }
      const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 100));
      const channel = req.query.channel ? String(req.query.channel).trim() : null;
      const logs = await getUserCommandLogs(username, { limit, channel });

      // Resolve emote image URLs for any emotes appearing in the returned logs
      const emotes = {};
      const candidateTokens = new Set();
      for (const log of logs) {
        for (const field of [log.command, log.response]) {
          if (!field) continue;
          for (const raw of String(field).split(/\s+/)) {
            if (!raw) continue;
            candidateTokens.add(raw);
            const stripped = raw.replace(/^[^A-Za-z0-9_]+|[^A-Za-z0-9_]+$/g, '');
            if (stripped && stripped !== raw) candidateTokens.add(stripped);
          }
        }
      }

      const missingTokens = [];
      for (const token of candidateTokens) {
        const tp = thirdPartyEmotes && thirdPartyEmotes.get(token);
        const tw = twitchEmoteUrls && twitchEmoteUrls.get(token);
        if (tp && tp.url) {
          emotes[token] = tp.url;
        } else if (tw) {
          emotes[token] = tw;
        } else {
          missingTokens.push(token);
        }
      }

      const db = getDb();
      if (db && missingTokens.length > 0) {
        const chunkSize = 200;
        for (let i = 0; i < missingTokens.length; i += chunkSize) {
          const chunk = missingTokens.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(',');
          const rows = await db.all(
            `SELECT emote, emote_url FROM emote_stats WHERE emote_url IS NOT NULL AND emote IN (${placeholders})`,
            chunk
          );
          for (const row of rows) {
            if (row.emote && row.emote_url) {
              emotes[row.emote] = row.emote_url;
            }
          }
        }
      }

      res.json({ success: true, logs, emotes });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete('/api/dashboard/spam-timeout/:username', adminAuth, (req, res) => {
    try {
      const username = req.params.username;
      if (spamTimeouts && spamTimeouts.has(username)) {
        spamTimeouts.delete(username);
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/export-database', adminAuth, (req, res) => {
    const dbPath = getCurrentDbPath ? getCurrentDbPath() : path.join(__dirname, 'data', 'database.sqlite');
    if (fs.existsSync(dbPath)) {
      res.download(dbPath, `database_backup_${resolveCurrentChannelId()}_${Date.now()}.sqlite`);
    } else {
      res.status(404).send('Database not found!');
    }
  });

  // Totals only: shows whether yearly recap tracking is running
  app.get('/api/admin/recap/status', adminAuth, async (req, res) => {
    try {
      if (!getRecapStatus) return res.status(503).json({ success: false, error: 'Recap tracking is not available' });
      res.json({ success: true, ...(await getRecapStatus()) });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get('/export-command-logs', adminAuth, async (req, res) => {
    try {
      const logsPath = commandLogsDbPath || path.join(__dirname, 'data', 'command_logs.sqlite');
      if (checkpointCommandLogsDb) {
        await checkpointCommandLogsDb();
      }
      if (fs.existsSync(logsPath)) {
        res.download(logsPath, `command_logs_backup_${Date.now()}.sqlite`);
      } else {
        res.status(404).send('Command logs database not found!');
      }
    } catch (error) {
      res.status(500).send(`Failed to export command logs: ${error.message}`);
    }
  });

  app.get('/export-recap', adminAuth, async (req, res) => {
    let tempDir;
    const cleanUp = () => {
      if (tempDir) fs.rm(tempDir, { recursive: true, force: true }, () => {});
    };
    try {
      if (!exportRecapDb) return res.status(503).send('Recap tracking is not available');
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recap-export-'));
      const copyPath = path.join(tempDir, 'recap.sqlite');
      await exportRecapDb(copyPath);
      res.download(copyPath, `recap_backup_${Date.now()}.sqlite`, (error) => {
        cleanUp();
        if (error && !res.headersSent) res.status(500).send('Failed to export recap database');
      });
    } catch (error) {
      cleanUp();
      res.status(500).send(`Failed to export recap database: ${error.message}`);
    }
  });

  app.get('/export-playsounds', adminAuth, (req, res) => {
    const soundsDir = getSoundsDir();
    if (!fs.existsSync(soundsDir)) {
      return res.status(404).send('Playsounds directory not found!');
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=playsounds_backup_${Date.now()}.zip`);

    const archive = new ZipArchive({
      zlib: { level: 9 }
    });

    archive.on('error', function(err) {
      res.status(500).send({ error: err.message });
    });

    archive.pipe(res);
    archive.directory(soundsDir, false);
    archive.finalize();
  });
}

function broadcastToCurrentChannel(payload) {
  const channelId = resolveCurrentChannelId();
  sseClients
    .filter(client => client.channelId === channelId)
    .forEach(client => client.res.write(payload));
}

export function broadcastEmote(url, isZeroWidth = false, messageId = null, customX = null, customY = null, modifiers = []) {
  const data = JSON.stringify({ 
    type: 'emote', 
    url, 
    isZeroWidth, 
    messageId,
    customX,
    customY,
    modifiers
  });
  broadcastToCurrentChannel(`data: ${data}\n\n`);
}

export function broadcastAudio(filename, volume = 1.0, pitch = 1.0) {
  broadcastAudioSequence([{ file: filename, volume, pitch }]);
}

// Sounds in one sequence play back-to-back on the overlay (used for !playsound combos)
export function broadcastAudioSequence(sounds) {
  const payload = `data: ${JSON.stringify({ type: 'audio', sounds })}\n\n`;
  broadcastToCurrentChannel(payload);
}

export function broadcastConfig(globalConfig) {
  const duration = parseInt(globalConfig['cmd_!showemote_duration']) || parseInt(process.env.EMOTE_DURATION_MS) || 5000;
  const size = parseInt(globalConfig['cmd_!showemote_size']) || parseInt(process.env.EMOTE_SIZE_PX) || 150;
  const payload = `data: ${JSON.stringify({ type: 'config_update', durationMs: duration, sizePx: size })}\n\n`;
  broadcastToCurrentChannel(payload);
}

export function broadcastBetState(bet) {
  if (!bet || bet.isHidden) return;
  const payloadData = {
    description: bet.description,
    isOpen: bet.isOpen,
    totalPool: bet.totalPool,
    endTime: bet.endTime || null,
    durationMs: bet.durationMs || null,
    choices: []
  };

  bet.choices.forEach(choice => {
    const pool = bet.pools[choice] || 0;
    const odds = pool > 0 ? (bet.totalPool / pool).toFixed(2) : '?';
    
    let usersCount = 0;
    let topBettorName = 'N/A';
    let topBetAmount = 0;
    
    for (const [user, userBet] of Object.entries(bet.userBets)) {
      if (userBet.choice === choice) {
        usersCount++;
        if (userBet.amount > topBetAmount) {
          topBetAmount = userBet.amount;
          topBettorName = user;
        }
      }
    }

    const percentage = bet.totalPool > 0 ? Math.round((pool / bet.totalPool) * 100) : 50;

    payloadData.choices.push({
      name: choice,
      totalPoints: pool,
      ratio: odds,
      usersCount,
      topBetAmount,
      topBettorName,
      percentage
    });
  });

  const payload = `data: ${JSON.stringify({ type: 'bet_update', bet: payloadData })}\n\n`;
  broadcastToCurrentChannel(payload);
}

export function clearBetState(resultData = null) {
  const payload = `data: ${JSON.stringify({ type: 'bet_clear', result: resultData })}\n\n`;
  broadcastToCurrentChannel(payload);
}

export function broadcastChatWarState(war) {
  if (!war || war.isHidden) return;
  const payloadData = {
    emote1: war.emote1,
    emote2: war.emote2,
    emoteUrl1: war.emoteUrl1,
    emoteUrl2: war.emoteUrl2,
    cost: war.cost,
    score1: war.score1,
    score2: war.score2,
    endTime: war.endTime || null,
    durationMs: war.durationMs || null
  };
  const payload = `data: ${JSON.stringify({ type: 'chatwar_update', war: payloadData })}\n\n`;
  broadcastToCurrentChannel(payload);
}

export function clearChatWarState(winnerData = null) {
  const payload = `data: ${JSON.stringify({ type: 'chatwar_clear', winner: winnerData })}\n\n`;
  broadcastToCurrentChannel(payload);
}

export function clearEmotes() {
  const payload = `data: ${JSON.stringify({ type: 'clear_emotes' })}\n\n`;
  broadcastToCurrentChannel(payload);
}

