// In-memory record of who recently earned points on each stream, for the public
// dashboard. Nothing here is saved, so it starts empty after a restart.
export const MAX_LISTED_RECIPIENTS = 40;

const toPublicRecipient = ({ username, amount, isSub }) => ({
  username,
  amount,
  isSub: Boolean(isSub),
});

function summarize(recipients) {
  const users = new Map();
  let totalPoints = 0;
  for (const { username, amount, isSub } of recipients) {
    totalPoints += amount;
    users.set(username, Boolean(isSub));
  }
  const subUsers = [...users.values()].filter(Boolean).length;
  return {
    totalUsers: users.size,
    subUsers,
    nonsubUsers: users.size - subUsers,
    totalPoints,
  };
}

// Timed payouts: everyone in the chat list is paid at once.
export function createPassivePayout(recipients, awardedAt = Date.now()) {
  const subsFirst = [
    ...recipients.filter((recipient) => recipient.isSub),
    ...recipients.filter((recipient) => !recipient.isSub),
  ];
  return {
    awardedAt,
    ...summarize(recipients),
    recipients: subsFirst.slice(0, MAX_LISTED_RECIPIENTS).map(toPublicRecipient),
  };
}

// Chat rewards: each chatter is paid on their own cooldown, so keep one
// cooldown's worth of rewards instead of a single payout.
export function addChatRewards(existing, added, windowMs, now = Date.now()) {
  return [...existing, ...added].filter(
    (reward) => now - reward.awardedAt < windowMs,
  );
}

export function summarizeChatRewards(rewards, windowMs, now = Date.now()) {
  const recent = addChatRewards(rewards, [], windowMs, now).sort(
    (a, b) => b.awardedAt - a.awardedAt,
  );
  if (recent.length === 0) return null;

  const listed = new Map();
  for (const reward of recent) {
    if (listed.size >= MAX_LISTED_RECIPIENTS) break;
    if (!listed.has(reward.username))
      listed.set(reward.username, toPublicRecipient(reward));
  }
  return {
    awardedAt: recent[0].awardedAt,
    ...summarize(recent),
    recipients: [...listed.values()],
  };
}

// The channel picked for the watch banner comes first, which makes it the
// dashboard's default. The main stream follows.
export function orderPointStreams(runtimes, selectedLogin) {
  const selected = String(selectedLogin || "")
    .trim()
    .replace(/^#/, "")
    .toLowerCase();
  return [
    ...runtimes.filter((runtime) => runtime.login === selected),
    ...runtimes.filter(
      (runtime) => runtime.isMain && runtime.login !== selected,
    ),
  ];
}
