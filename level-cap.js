export function getLevelBase(mainConfig = {}) {
  const parsed = parseInt(mainConfig["level_base_cost"] || "200", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 200;
}

export function getXpForLevel(lvl, baseCost) {
  const safeLvl = Math.max(1, Number(lvl) || 1);
  return baseCost * Math.pow(safeLvl - 1, 2);
}

export function getLevelFromXp(xp, baseCost) {
  return Math.floor(Math.sqrt(Math.max(0, Number(xp) || 0) / baseCost)) + 1;
}

export function getLevelCapConfig(channelConfig = {}) {
  const baseCapRaw = parseInt(channelConfig["level_cap_base"] ?? "100", 10);
  const stepRaw = parseInt(channelConfig["level_cap_step"] ?? "10", 10);
  const maxUsersRaw = parseInt(channelConfig["level_cap_max_users"] ?? "16", 10);
  const milestonesRaw = parseInt(
    channelConfig["level_cap_milestones"] ?? "0",
    10,
  );

  return {
    baseCap: Number.isFinite(baseCapRaw) && baseCapRaw >= 1 ? baseCapRaw : 100,
    step: Number.isFinite(stepRaw) && stepRaw >= 1 ? stepRaw : 10,
    maxUsers:
      Number.isFinite(maxUsersRaw) && maxUsersRaw >= 0 ? maxUsersRaw : 16,
    milestones:
      Number.isFinite(milestonesRaw) && milestonesRaw >= 0 ? milestonesRaw : 0,
  };
}

export function getUsersRequiredForMilestone(milestone, maxUsers = 16) {
  const safeMilestone = Math.max(0, Number(milestone) || 0);
  const doubled = Math.pow(2, safeMilestone);
  return maxUsers > 0 ? Math.min(doubled, maxUsers) : doubled;
}

export function getCurrentLevelCap(channelConfig = {}) {
  const { baseCap, step, milestones } = getLevelCapConfig(channelConfig);
  return baseCap + milestones * step;
}

export function clampLevelUpSpend({
  currentXp,
  spendAmount,
  pointsToXpRate,
  xpMultiplier = 1.0,
  capXp,
}) {
  const safeCurrentXp = Math.max(0, Number(currentXp) || 0);
  const safeSpend = Math.max(0, Math.floor(Number(spendAmount) || 0));
  const xpRoom = Math.max(0, capXp - safeCurrentXp);

  if (xpRoom <= 0 || safeSpend <= 0) {
    return { spendAmount: 0, gainedXp: 0, hitCap: true, clamped: true };
  }

  const baseGained = Math.floor(safeSpend * pointsToXpRate);
  const rawGainedXp = Math.floor(baseGained * xpMultiplier);

  if (rawGainedXp <= xpRoom) {
    return {
      spendAmount: safeSpend,
      gainedXp: rawGainedXp,
      hitCap: safeCurrentXp + rawGainedXp >= capXp,
      clamped: false,
    };
  }

  const effectiveRate = Math.max(0.000001, pointsToXpRate * xpMultiplier);
  const exactSpend = Math.min(safeSpend, Math.max(1, Math.ceil(xpRoom / effectiveRate)));
  return {
    spendAmount: exactSpend,
    gainedXp: xpRoom,
    hitCap: true,
    clamped: true,
  };
}

export async function syncLevelCapMilestones(
  db,
  channelConfig = {},
  mainConfig = channelConfig,
) {
  const baseCost = getLevelBase(mainConfig);
  const cfg = getLevelCapConfig(channelConfig);
  let milestones = cfg.milestones;
  const previousCap = cfg.baseCap + milestones * cfg.step;
  let advanced = false;

  let currentCap = previousCap;
  let usersAtCap = 0;
  let usersRequired = getUsersRequiredForMilestone(milestones, cfg.maxUsers);

  // Guard against infinite loops if something misconfigured
  for (let guard = 0; guard < 500; guard++) {
    currentCap = cfg.baseCap + milestones * cfg.step;
    const capXp = getXpForLevel(currentCap, baseCost);
    const row = await db.get(
      "SELECT COUNT(*) AS cnt FROM users WHERE xp >= ?",
      [capXp],
    );
    usersAtCap = row ? row.cnt : 0;
    usersRequired = getUsersRequiredForMilestone(milestones, cfg.maxUsers);

    if (usersAtCap >= usersRequired) {
      milestones++;
      advanced = true;
    } else {
      break;
    }
  }

  if (advanced) {
    channelConfig["level_cap_milestones"] = String(milestones);
    await db.run(
      "INSERT INTO app_config (key, value) VALUES ('level_cap_milestones', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [String(milestones)],
    );
  }

  return {
    baseCap: cfg.baseCap,
    step: cfg.step,
    maxUsers: cfg.maxUsers,
    milestones,
    previousCap,
    currentCap,
    nextCap: currentCap + cfg.step,
    usersAtCap,
    usersRequired,
    advanced,
  };
}

export async function clampAllUsersToLevelCap(
  db,
  channelConfig = {},
  mainConfig = channelConfig,
) {
  const baseCost = getLevelBase(mainConfig);
  const currentCap = getCurrentLevelCap(channelConfig);
  const capXp = getXpForLevel(currentCap, baseCost);
  const res = await db.run("UPDATE users SET xp = ? WHERE xp > ?", [
    capXp,
    capXp,
  ]);
  return {
    currentCap,
    capXp,
    clampedUsers: res && typeof res.changes === "number" ? res.changes : 0,
  };
}
