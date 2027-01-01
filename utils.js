export const parseTime = (timeStr) => {
  if (!timeStr) return 5 * 60 * 1000; 
  const match = timeStr.match(/^(\d+)([smh])$/);
  if (!match) return 5 * 60 * 1000;
  const val = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === 's') return val * 1000;
  if (unit === 'm') return val * 60 * 1000;
  if (unit === 'h') return val * 60 * 60 * 1000;
  return 5 * 60 * 1000;
};

export const parseFlexibleTime = (timeStr) => {
  if (/^\d+$/.test(timeStr)) return parseInt(timeStr, 10);
  const match = timeStr.match(/^(\d+)([smh])$/i);
  if (!match) return NaN;
  const val = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (unit === 's') return val * 1000;
  if (unit === 'm') return val * 60 * 1000;
  if (unit === 'h') return val * 60 * 60 * 1000;
  return NaN;
};

const AMOUNT_MULTIPLIERS = { k: 1_000, m: 1_000_000, b: 1_000_000_000 };

// Reads 500, 10k, 2.5m, 1b and 10,000. Anything else is NaN rather than a
// partial number, so a typo never spends the wrong amount.
export const parseAmount = (amountStr) => {
  let text = String(amountStr ?? "").trim().toLowerCase();
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replaceAll(",", "");

  const match = text.match(/^([+-]?(?:\d+\.?\d*|\.\d+))([kmb]?)$/);
  if (!match) return NaN;
  const value = Number(match[1]) * (AMOUNT_MULTIPLIERS[match[2]] ?? 1);
  // 2.3 * 1,000,000 is 2299999.9999999995, so tidy it before rounding down
  return Math.floor(Math.round(value * 1000) / 1000);
};

export function adminAuth(req, res, next) {
  const password = process.env.ADMIN_PASSWORD;
  const user = process.env.ADMIN_USER;

  if (!password) {
    return res.status(401).send('Admin access disabled. Please set ADMIN_PASSWORD in your environment variables.');
  }

  const b64auth = (req.headers.authorization || '').split(' ')[1] || '';
  const [login, pwd] = Buffer.from(b64auth, 'base64').toString().split(':');

  if (login === user && pwd === password) {
    return next();
  }

  res.set('WWW-Authenticate', 'Basic realm="Admin Panel"');
  res.status(401).send('Authentication required.');
}
