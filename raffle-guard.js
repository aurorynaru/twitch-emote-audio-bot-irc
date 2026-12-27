function parsePatternList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[\n,]+/)
    .map((entry) => entry.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean);
}

function matchesPattern(username, pattern) {
  if (!pattern) return false;
  if (!pattern.includes("*")) {
    return username === pattern;
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
  return regex.test(username);
}

export function isRaffleBlacklisted(username, blacklistRaw = "", whitelistRaw = "") {
  const normalized = String(username || "").trim().replace(/^@/, "").toLowerCase();
  if (!normalized) return false;

  const whitelist = parsePatternList(whitelistRaw);
  for (const allowPattern of whitelist) {
    if (matchesPattern(normalized, allowPattern)) {
      return false;
    }
  }

  const blacklist = parsePatternList(blacklistRaw);
  for (const blockPattern of blacklist) {
    if (matchesPattern(normalized, blockPattern)) {
      return true;
    }
  }

  return false;
}

export function evaluateRaffleEligibility({
  username,
  isMod = false,
  blacklistRaw = "",
  whitelistRaw = "",
  minAccountAgeDays = 0,
  accountCreatedAtMs = null,
  minRealChatMessages = 0,
  realChatMessageCount = 0,
  realChatWindowDays = 0,
  lastRealChatTimeMs = 0,
  now = Date.now(),
}) {
  if (isRaffleBlacklisted(username, blacklistRaw, whitelistRaw)) {
    return { allowed: false, reason: "blacklisted" };
  }

  if (isMod) {
    return { allowed: true, reason: null };
  }

  const minAge = Math.max(0, Number(minAccountAgeDays) || 0);
  if (minAge > 0 && accountCreatedAtMs && accountCreatedAtMs > 0) {
    const requiredMs = minAge * 24 * 60 * 60 * 1000;
    if (now - accountCreatedAtMs < requiredMs) {
      return { allowed: false, reason: "account_age" };
    }
  }

  const minMsgs = Math.max(0, Number(minRealChatMessages) || 0);
  if (minMsgs > 0) {
    if ((Number(realChatMessageCount) || 0) < minMsgs) {
      return { allowed: false, reason: "real_chat_count" };
    }
  }

  const windowDays = Math.max(0, Number(realChatWindowDays) || 0);
  if (windowDays > 0) {
    const windowMs = windowDays * 24 * 60 * 60 * 1000;
    if (!lastRealChatTimeMs || now - lastRealChatTimeMs > windowMs) {
      return { allowed: false, reason: "real_chat_window" };
    }
  }

  return { allowed: true, reason: null };
}
