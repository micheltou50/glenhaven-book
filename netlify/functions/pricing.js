// ── pricing.js — server-side price calculation ───────────────
// Mirrors js/pricing.js (the front-end engine) EXACTLY so the server can
// compute the authoritative charge amount. Never trust a price sent by the
// browser — a tampered request must not be able to set its own total.
//
// Dates are parsed as UTC midnight and read with getUTC* so the result does
// not drift with the server's timezone (Netlify runs in UTC; guests are in AEST).

const DEFAULTS = {
  baseRate: 320, baseGuests: 2, extraGuest: 40, cleaningFee: 150, maxGuests: 8,
  friSurcharge: 60, satSurcharge: 80, peakPct: 25, lowPct: -10,
};
const DEFAULT_HOLIDAY_PRICES = {
  '12-25': 550, '12-26': 550, '01-01': 650, '12-31': 650, '04-18': 480, '04-20': 480,
};
const DEFAULT_LOS = { nights3: 5, nights5: 10, nights7: 15 };
const DEFAULT_MIN_NIGHTS = { weekday: 2, weekend: 3, peak: 4 };

function num(v, d) { const n = parseFloat(v); return Number.isFinite(n) ? n : d; }
function simpleNumber(value) {
  if ((typeof value !== 'number' && typeof value !== 'string')
      || (typeof value === 'string' && !value.trim())) return NaN;
  return Number(value);
}

function resolvePricing(cfg) {
  const p = (cfg && cfg.pricing) || {};
  if (p.mode === 'simple') {
    const weekdayRate = simpleNumber(p.weekdayRate), weekendRate = simpleNumber(p.weekendRate);
    const cleaningFee = simpleNumber(p.cleaningFee), maxGuests = simpleNumber(p.maxGuests);
    const weekdayMin = simpleNumber(p.minNights?.weekday), weekendMin = simpleNumber(p.minNights?.weekend);
    if (!Number.isFinite(weekdayRate) || weekdayRate <= 0 || !Number.isFinite(weekendRate) || weekendRate <= 0
      || !Number.isFinite(cleaningFee) || cleaningFee < 0 || !Number.isInteger(maxGuests) || maxGuests < 1
      || !Number.isInteger(weekdayMin) || weekdayMin < 1 || weekdayMin > 365
      || !Number.isInteger(weekendMin) || weekendMin < 1 || weekendMin > 365) return null;
    return {
      mode: 'simple', weekdayRate, weekendRate, baseRate: weekdayRate, cleaningFee, maxGuests,
      baseGuests: maxGuests, extraGuest: 0, friSurcharge: 0, satSurcharge: 0, peakPct: 0, lowPct: 0,
      holidayPrices: {}, losDiscounts: { nights3: 0, nights5: 0, nights7: 0 },
      minNights: { weekday: weekdayMin, weekend: weekendMin },
    };
  }
  if (p.mode != null && p.mode !== 'legacy') return null;
  const maxFromProp = cfg && cfg.property ? cfg.property.guests : undefined;
  return {
    mode: 'legacy',
    baseRate:     num(p.baseRate, DEFAULTS.baseRate),
    baseGuests:   num(p.baseGuests, DEFAULTS.baseGuests),
    extraGuest:   num(p.extraGuest, DEFAULTS.extraGuest),
    cleaningFee:  num(p.cleaningFee, DEFAULTS.cleaningFee),
    maxGuests:    num(p.maxGuests != null ? p.maxGuests : maxFromProp, DEFAULTS.maxGuests),
    friSurcharge: num(p.friSurcharge, DEFAULTS.friSurcharge),
    satSurcharge: num(p.satSurcharge, DEFAULTS.satSurcharge),
    peakPct:      num(p.peakPct, DEFAULTS.peakPct),
    lowPct:       num(p.lowPct, DEFAULTS.lowPct),
    holidayPrices: { ...DEFAULT_HOLIDAY_PRICES, ...(p.holidayPrices || {}) },
    losDiscounts:  { ...DEFAULT_LOS, ...(p.losDiscounts || {}) },
    minNights: Object.fromEntries(Object.entries(DEFAULT_MIN_NIGHTS).map(([type, fallback]) => [type, Number(p.minNights?.[type] ?? fallback)])),
  };
}

function parseISO(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const date = new Date(iso + 'T00:00:00Z');
  return !isNaN(date) && date.toISOString().slice(0, 10) === iso ? date : null;
}
function toISO(d)      { return d.toISOString().slice(0, 10); }

function peakSeason(monthIndex0) {
  const m = monthIndex0 + 1;
  if (m === 12 || m === 1) return 'peak';
  if (m >= 5 && m <= 8) return 'low';
  return 'standard';
}

function nightlyRate(dateUTC, extraGuests, P, overrides) {
  const iso = toISO(dateUTC);
  // 1. Per-date override (admin pricing calendar)
  if (overrides && overrides[iso] != null) {
    return overrides[iso] + extraGuests * P.extraGuest;
  }
  if (P.mode === 'simple') return [5, 6].includes(dateUTC.getUTCDay()) ? P.weekendRate : P.weekdayRate;
  // 2. Holiday price (MM-DD)
  const key = iso.slice(5);
  if (P.holidayPrices[key] != null) {
    return P.holidayPrices[key] + extraGuests * P.extraGuest;
  }
  // 3. Base rate + weekend surcharge + season multiplier
  let base = P.baseRate;
  const day = dateUTC.getUTCDay();
  if (day === 5) base += P.friSurcharge;   // Friday
  if (day === 6) base += P.satSurcharge;   // Saturday
  const season = peakSeason(dateUTC.getUTCMonth());
  if (season === 'peak') base *= (1 + P.peakPct / 100);
  if (season === 'low')  base *= (1 + P.lowPct / 100);
  return Math.round(base) + extraGuests * P.extraGuest;
}

function losDiscountRate(nights, los) {
  if (nights >= 7) return (los.nights7 || 0) / 100;
  if (nights >= 5) return (los.nights5 || 0) / 100;
  if (nights >= 3) return (los.nights3 || 0) / 100;
  return 0;
}

// Returns { nights, nightlyTotal, discountAmt, subtotal, cleaningFee, total,
//           extraGuests, maxGuests } or null for invalid input.
function calcServerPrice({ checkIn, checkOut, guests, cfg, overrides }) {
  if (!checkIn || !checkOut) return null;
  const start = parseISO(checkIn);
  const end   = parseISO(checkOut);
  if (!start || !end) return null;
  const nights = Math.round((end - start) / 86400000);
  if (!Number.isFinite(nights) || nights < 1) return null;

  const P = resolvePricing(cfg);
  if (!P) return null;
  const g = parseInt(guests) || 1;
  const extraGuests = P.mode === 'simple' ? 0 : Math.max(0, g - P.baseGuests);

  let nightlyTotal = 0;
  for (let i = 0; i < nights; i++) {
    const d = new Date(start.getTime() + i * 86400000);
    nightlyTotal += nightlyRate(d, extraGuests, P, overrides);
  }

  const discountAmt = Math.round(nightlyTotal * losDiscountRate(nights, P.losDiscounts));
  const subtotal    = nightlyTotal - discountAmt;
  const total       = subtotal + P.cleaningFee;
  if (!Number.isFinite(total)) return null;

  return {
    nights, nightlyTotal, discountAmt, subtotal,
    cleaningFee: P.cleaningFee, total, extraGuests, maxGuests: P.maxGuests,
  };
}

function getServerMinNights(checkIn, cfg) {
  const date = parseISO(checkIn), pricing = resolvePricing(cfg);
  if (!date || !pricing) throw new Error('Invalid stay configuration');
  const type = pricing.mode !== 'simple' && peakSeason(date.getUTCMonth()) === 'peak'
    ? 'peak' : [5, 6].includes(date.getUTCDay()) ? 'weekend' : 'weekday';
  const minimum = pricing.minNights[type];
  if (!Number.isInteger(minimum) || minimum < 1 || minimum > 365) throw new Error('Invalid stay configuration');
  return minimum;
}

module.exports = { calcServerPrice, resolvePricing, getServerMinNights };
