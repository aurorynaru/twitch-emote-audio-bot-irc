// One scheduled economy reset per channel.
//
// Schedules are kept outside the channel databases on purpose: restoring an old backup
// must never bring back an old schedule and wipe the data that was just restored.
import fs from "fs";

// A reset missed by more than this (the bot was offline) is skipped, not run late.
export const MAX_LATE_MS = 60 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;

export function createScheduledResets({ filePath, runReset }) {
  let channels = {};
  try {
    if (fs.existsSync(filePath))
      channels = JSON.parse(fs.readFileSync(filePath, "utf8")) || {};
  } catch (error) {
    console.error("! Could not read scheduled resets:", error.message);
  }
  const running = new Set();

  function save() {
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(channels, null, 2));
    fs.renameSync(tempPath, filePath);
  }

  function update(channelId, changes) {
    channels[channelId] = { ...channels[channelId], ...changes };
    save();
  }

  function finish(channelId, schedule, status) {
    const last = { ...schedule, status, finishedAt: Date.now() };
    // Keep a newer schedule that was set while this one was running
    const isCurrent = channels[channelId].next === schedule;
    update(channelId, isCurrent ? { next: null, last } : { last });
  }

  return {
    get(channelId) {
      const { next = null, last = null } = channels[channelId] || {};
      return { next, last };
    },

    set(channelId, { at, includeRecap = false, createdBy }) {
      if (!Number.isFinite(at) || at <= Date.now())
        throw new RangeError("Pick a time in the future.");
      const previous = channels[channelId];
      try {
        update(channelId, { next: { at, includeRecap, createdBy } });
      } catch (error) {
        // Never leave a reset armed that the admin was told had failed
        channels[channelId] = previous;
        throw error;
      }
    },

    cancel(channelId) {
      update(channelId, { next: null });
    },

    // Call regularly for each channel.
    async check(channelId) {
      const schedule = channels[channelId]?.next;
      const now = Date.now();
      if (!schedule || now < schedule.at || running.has(channelId)) return;
      if (now - schedule.at > MAX_LATE_MS) {
        finish(channelId, schedule, "missed");
        return;
      }
      if (now < (schedule.retryAt || 0)) return;
      running.add(channelId);
      try {
        await runReset(schedule);
      } catch (error) {
        schedule.error = error.message;
        schedule.retryAt = Date.now() + RETRY_DELAY_MS;
        throw error;
      } finally {
        running.delete(channelId);
      }
      delete schedule.error;
      delete schedule.retryAt;
      finish(channelId, schedule, "done");
    },
  };
}
