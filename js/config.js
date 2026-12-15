/* ── config.js — shared mutable configuration ── */

const DEFAULT_LOS = { nights3: 5, nights5: 10, nights7: 15 };
const DEFAULT_MIN_NIGHTS = { weekday: 2, weekend: 3, peak: 4 };
const DEFAULT_PRICING = {
  PRICING_MODE: 'legacy', PRICING_VALID: true,
  WEEKDAY_RATE: null, WEEKEND_RATE: null,
  BASE_RATE: 320, BASE_GUESTS: 2, EXTRA_GUEST: 40, CLEANING_FEE: 150,
  MAX_GUESTS: 8, FRI_SURCHARGE: 60, SAT_SURCHARGE: 80, PEAK_PCT: 25, LOW_PCT: -10,
};
const DEFAULT_HOLIDAY_PRICES = {
  '12-25': 550, '12-26': 550, '01-01': 650, '12-31': 650, '04-18': 480, '04-20': 480,
};

export const LOS_DISCOUNTS = { ...DEFAULT_LOS };

export const CONFIG = {
  WEBHOOK_URL    : '/api/book',
  AVAIL_URL      : '/api/availability',
  CONFIG_URL     : '/api/config',
  ...DEFAULT_PRICING,
  MIN_NIGHTS: { ...DEFAULT_MIN_NIGHTS },
};

export let HOLIDAY_PRICES = { ...DEFAULT_HOLIDAY_PRICES };

// Allow full replacement of HOLIDAY_PRICES from site-config
export function setHolidayPrices(obj) {
  HOLIDAY_PRICES = obj;
}

function legacyNumber(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function simpleNumber(value) {
  if ((typeof value !== 'number' && typeof value !== 'string')
      || (typeof value === 'string' && !value.trim())) return NaN;
  return Number(value);
}

// Accept a complete site config, just like the authoritative server resolver.
// Start from defaults each time: cached simple rules must not leave zero fees
// or disabled discounts behind when a later configuration uses legacy mode.
export function applyPricingConfig(cfg) {
  Object.assign(CONFIG, DEFAULT_PRICING, { MIN_NIGHTS: { ...DEFAULT_MIN_NIGHTS } });
  for (const key of Object.keys(LOS_DISCOUNTS)) delete LOS_DISCOUNTS[key];
  Object.assign(LOS_DISCOUNTS, DEFAULT_LOS);
  setHolidayPrices({ ...DEFAULT_HOLIDAY_PRICES });

  const p = cfg?.pricing || {};
  if (p.mode === 'simple') {
    CONFIG.PRICING_MODE = 'simple';
    const weekday = simpleNumber(p.weekdayRate), weekend = simpleNumber(p.weekendRate);
    const cleaning = simpleNumber(p.cleaningFee), max = simpleNumber(p.maxGuests);
    const weekdayMin = simpleNumber(p.minNights?.weekday), weekendMin = simpleNumber(p.minNights?.weekend);
    CONFIG.PRICING_VALID = Number.isFinite(weekday) && weekday > 0
      && Number.isFinite(weekend) && weekend > 0
      && Number.isFinite(cleaning) && cleaning >= 0
      && Number.isInteger(max) && max > 0
      && Number.isInteger(weekdayMin) && weekdayMin >= 1 && weekdayMin <= 365
      && Number.isInteger(weekendMin) && weekendMin >= 1 && weekendMin <= 365;
    CONFIG.WEEKDAY_RATE = weekday;
    CONFIG.WEEKEND_RATE = weekend;
    CONFIG.BASE_RATE = weekday;
    CONFIG.CLEANING_FEE = cleaning;
    CONFIG.MAX_GUESTS = max;
    CONFIG.BASE_GUESTS = max;
    CONFIG.EXTRA_GUEST = 0;
    CONFIG.FRI_SURCHARGE = CONFIG.SAT_SURCHARGE = CONFIG.PEAK_PCT = CONFIG.LOW_PCT = 0;
    CONFIG.MIN_NIGHTS = { weekday: weekdayMin, weekend: weekendMin, peak: weekdayMin };
    Object.assign(LOS_DISCOUNTS, { nights3: 0, nights5: 0, nights7: 0 });
    setHolidayPrices({});
    return CONFIG.PRICING_VALID;
  }
  if (p.mode != null && p.mode !== 'legacy') CONFIG.PRICING_VALID = false;
  const fields = {
    baseRate: 'BASE_RATE', baseGuests: 'BASE_GUESTS', extraGuest: 'EXTRA_GUEST',
    cleaningFee: 'CLEANING_FEE', friSurcharge: 'FRI_SURCHARGE', satSurcharge: 'SAT_SURCHARGE',
    peakPct: 'PEAK_PCT', lowPct: 'LOW_PCT',
  };
  for (const [field, key] of Object.entries(fields)) CONFIG[key] = legacyNumber(p[field], DEFAULT_PRICING[key]);
  CONFIG.MAX_GUESTS = legacyNumber(p.maxGuests != null ? p.maxGuests : cfg?.property?.guests, DEFAULT_PRICING.MAX_GUESTS);
  for (const type of Object.keys(DEFAULT_MIN_NIGHTS)) {
    CONFIG.MIN_NIGHTS[type] = Number(p.minNights?.[type] ?? DEFAULT_MIN_NIGHTS[type]);
  }
  setHolidayPrices({ ...DEFAULT_HOLIDAY_PRICES, ...(p.holidayPrices || {}) });
  Object.assign(LOS_DISCOUNTS, p.losDiscounts || {});
  return CONFIG.PRICING_VALID;
}
