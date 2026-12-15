const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const quietConsole = { log() {}, warn() {}, error() {} };
const withoutModules = source => source.replace(/^import\s[\s\S]*?;\s*$/gm, '').replace(/^export\s+/gm, '');

function frontend(config, overrides = {}) {
  const context = vm.createContext({
    Date, Intl, URL, URLSearchParams,
    console: quietConsole,
    localStorage: { getItem: () => null, setItem() {} },
    window: { location: { pathname: '/booking.html' } },
    document: {
      title: 'Book — Glenhaven', getElementById: () => null, querySelector: () => null,
      querySelectorAll: () => [], documentElement: { style: { setProperty() {} } },
    },
    setEl() {}, shadeColor: value => value, hexToRgba: value => value,
    getPriceOverride: iso => Object.hasOwn(overrides, iso) ? Number(overrides[iso]) : null,
    fetch: async () => { throw new Error('Unexpected network request'); },
  });
  for (const file of ['js/config.js', 'js/pricing.js', 'js/site-config.js']) {
    vm.runInContext(withoutModules(read(file)), context, { filename: file });
  }
  vm.runInContext('globalThis.api = { CONFIG, applySiteConfig, calcPrice, getMinNights, getLOSDiscount };', context);
  context.api.applySiteConfig(structuredClone(config));
  return context.api;
}

function serverPrice(config, checkIn, checkOut, guests = 2, overrides = {}) {
  return require('../netlify/functions/pricing').calcServerPrice({ checkIn, checkOut, guests, cfg: config, overrides });
}

function simpleConfig(changes = {}) {
  return { pricing: {
    mode: 'simple', weekdayRate: 300, weekendRate: 450, cleaningFee: 100, maxGuests: 8,
    minNights: { weekday: 2, weekend: 3 },
    // Saved advanced settings must have no effect while simple mode is selected.
    baseRate: 999, baseGuests: 1, extraGuest: 100, friSurcharge: 200, satSurcharge: 300,
    peakPct: 90, lowPct: -70, losDiscounts: { nights3: 50, nights5: 60, nights7: 70 },
    holidayPrices: { '12-25': 9999, '01-01': 8888 }, ...changes,
  } };
}

function compare(config, checkIn, checkOut, guests = 2, overrides = {}, expected) {
  const client = frontend(config, overrides).calcPrice(checkIn, checkOut, guests);
  const server = serverPrice(config, checkIn, checkOut, guests, overrides);
  assert(client, 'Browser must produce a valid quote');
  assert(server, 'Server must produce a valid quote');
  for (const key of ['nights', 'nightlyTotal', 'discountAmt', 'subtotal', 'cleaningFee', 'total', 'extraGuests']) {
    assert.equal(client[key], server[key], `Browser/server ${key} must agree for ${checkIn} → ${checkOut}`);
  }
  if (expected) {
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(server[key], value, `${key} must match the independently calculated quote`);
    }
  }
  return { client, server };
}

test('simple pricing uses Sun–Thu weekday rates and Fri/Sat weekend rates', () => {
  const config = simpleConfig();
  compare(config, '2027-02-01', '2027-02-04', 2, {}, { nightlyTotal: 900, discountAmt: 0, total: 1000 });
  compare(config, '2027-02-05', '2027-02-08', 2, {}, { nightlyTotal: 1200, discountAmt: 0, total: 1300 });
  const week = compare(config, '2027-02-01', '2027-02-08', 2, {}, {
    nights: 7, nightlyTotal: 2400, discountAmt: 0, total: 2500, extraGuests: 0,
  });
  assert.deepEqual(Array.from(week.client.nightlyRates), [300, 300, 300, 300, 450, 450, 300]);
  assert.equal(week.client.losDiscount, 0);
});

test('simple pricing includes every guest up to capacity without extra guest fees', () => {
  const config = simpleConfig();
  const one = compare(config, '2027-02-01', '2027-02-08', 1);
  const eight = compare(config, '2027-02-01', '2027-02-08', 8);
  assert.equal(one.server.total, eight.server.total);
  assert.equal(eight.server.extraGuests, 0);
  assert.equal(eight.server.maxGuests, 8);
});

test('simple pricing ignores legacy seasons, recurring holiday prices and length-of-stay discounts', () => {
  for (const [checkIn, checkOut] of [
    ['2026-12-25', '2026-12-28'], // Friday Christmas, then Saturday and Sunday.
    ['2027-01-01', '2027-01-04'], // Friday New Year.
    ['2027-05-07', '2027-05-10'], // Low-season Friday.
  ]) {
    compare(simpleConfig(), checkIn, checkOut, 8, {}, { nightlyTotal: 1200, discountAmt: 0, total: 1300 });
  }
});

test('date-specific overrides remain authoritative in both modes, including a zero rate', () => {
  compare(simpleConfig(), '2026-12-25', '2026-12-28', 8, { '2026-12-25': 725 }, {
    nightlyTotal: 1475, discountAmt: 0, total: 1575,
  });
  compare(simpleConfig(), '2027-02-05', '2027-02-08', 8, { '2027-02-05': 0 }, {
    nightlyTotal: 750, total: 850,
  });
  compare({}, '2027-02-01', '2027-02-03', 2, { '2027-02-01': 0 }, {
    nightlyTotal: 320, total: 470,
  });
  compare({}, '2027-02-01', '2027-02-03', 4, { '2027-02-01': 100 }, {
    nightlyTotal: 580, total: 730,
  });
});

test('legacy default prices, surcharges, seasons, guests and discounts retain their values', () => {
  compare({}, '2027-02-01', '2027-02-04', 2, {}, { nightlyTotal: 960, discountAmt: 48, total: 1062 });
  compare({}, '2027-02-05', '2027-02-08', 2, {}, { nightlyTotal: 1100, discountAmt: 55, total: 1195 });
  compare({}, '2027-02-05', '2027-02-08', 4, {}, { nightlyTotal: 1340, discountAmt: 67, total: 1423 });
  compare({}, '2027-05-07', '2027-05-10', 2, {}, { nightlyTotal: 990, discountAmt: 50, total: 1090 });
  compare({}, '2026-12-25', '2026-12-28', 2, {}, { nightlyTotal: 1500, discountAmt: 75, total: 1575 });
});

test('only explicit simple mode enables flat rates and switching back removes stale settings', () => {
  const client = frontend(simpleConfig());
  assert.equal(client.calcPrice('2027-02-01', '2027-02-04', 8).total, 1000);
  client.applySiteConfig({});
  assert.equal(client.CONFIG.PRICING_MODE, 'legacy');
  assert.equal(client.calcPrice('2027-02-01', '2027-02-04', 2).total, 1062);
  compare({ pricing: { mode: 'legacy', weekdayRate: 1, weekendRate: 1 } }, '2027-02-01', '2027-02-04', 2, {}, { total: 1062 });
});

test('unknown explicit pricing modes fail closed in both engines', () => {
  const config = { pricing: { mode: 'advanced', weekdayRate: 1, weekendRate: 1 } };
  assert.equal(frontend(config).calcPrice('2027-02-01', '2027-02-04', 2), null);
  assert.equal(serverPrice(config, '2027-02-01', '2027-02-04', 2), null);
});

test('legacy zero and null discount entries disable the selected discount while omission keeps defaults', () => {
  for (const value of [0, null]) {
    const config = { pricing: { losDiscounts: { nights3: value } } };
    const quote = compare(config, '2027-02-01', '2027-02-04', 2, {}, { discountAmt: 0, total: 1110 });
    assert.equal(quote.client.losDiscount, 0);
  }
  compare({ pricing: { losDiscounts: {} } }, '2027-02-01', '2027-02-04', 2, {}, { discountAmt: 48, total: 1062 });
  compare({ pricing: { losDiscounts: null } }, '2027-02-01', '2027-02-04', 2, {}, { discountAmt: 48, total: 1062 });
});

test('zero cleaning and guest fees are retained instead of replaced by defaults', () => {
  compare(simpleConfig({ cleaningFee: 0 }), '2027-02-05', '2027-02-08', 8, {}, { cleaningFee: 0, total: 1200 });
  compare({ pricing: { cleaningFee: 0, extraGuest: 0 } }, '2027-02-01', '2027-02-03', 8, {}, {
    nightlyTotal: 640, cleaningFee: 0, total: 640,
  });
});

test('pricing capacity takes precedence over display capacity in both engines', () => {
  const config = { ...simpleConfig(), property: { guests: 12 } };
  const client = frontend(config);
  assert.equal(client.CONFIG.MAX_GUESTS, 8);
  assert.equal(serverPrice(config, '2027-02-01', '2027-02-03').maxGuests, 8);
});

test('simple fields accept finite numeric strings consistently', () => {
  const config = simpleConfig({ weekdayRate: '300', weekendRate: '450', cleaningFee: '0', maxGuests: '8',
    minNights: { weekday: '2', weekend: '3' } });
  compare(config, '2027-02-05', '2027-02-08', 8, {}, { nightlyTotal: 1200, cleaningFee: 0, total: 1200 });
});

test('invalid simple settings cannot silently fall back to legacy prices', async t => {
  for (const [label, changes] of [
    ['zero weekday rate', { weekdayRate: 0 }], ['negative weekend rate', { weekendRate: -1 }],
    ['blank rate', { weekdayRate: ' ' }], ['null rate', { weekdayRate: null }],
    ['invalid rate', { weekendRate: 'invalid' }], ['negative cleaning fee', { cleaningFee: -1 }],
    ['zero capacity', { maxGuests: 0 }], ['fractional capacity', { maxGuests: 8.5 }],
    ['zero minimum', { minNights: { weekday: 0, weekend: 3 } }],
    ['missing minimum', { minNights: { weekday: 2 } }],
  ]) {
    await t.test(label, () => {
      const config = simpleConfig(changes);
      assert.equal(frontend(config).calcPrice('2027-02-01', '2027-02-04', 2), null);
      assert.equal(serverPrice(config, '2027-02-01', '2027-02-04', 2), null);
      assert.throws(() => require('../netlify/functions/pricing').getServerMinNights('2027-02-01', config));
    });
  }
});

test('browser and server minimum stays agree and simple mode ignores peak-season minimums', () => {
  const server = require('../netlify/functions/pricing');
  for (const [config, expected] of [
    [simpleConfig(), [3, 2, 2]],
    [{}, [4, 4, 2]],
    [simpleConfig({ minNights: { weekday: 1, weekend: 2 } }), [2, 1, 1]],
  ]) {
    const client = frontend(config);
    for (const [index, date] of ['2026-12-25', '2026-12-27', '2027-02-01'].entries()) {
      assert.equal(client.getMinNights(date), expected[index]);
      assert.equal(server.getServerMinNights(date, config), expected[index]);
    }
  }
});

test('quotes and minimum stays retain civil dates across timezones and DST boundaries', () => {
  const savedTimezone = process.env.TZ;
  try {
    for (const zone of ['UTC', 'Australia/Sydney', 'America/Los_Angeles', 'Pacific/Honolulu']) {
      process.env.TZ = zone;
      for (const [checkIn, checkOut] of [
        ['2027-02-05', '2027-02-08'], ['2027-04-02', '2027-04-05'],
        ['2027-10-01', '2027-10-04'], ['2027-03-12', '2027-03-15'],
      ]) {
        compare(simpleConfig(), checkIn, checkOut, 8, {}, { nights: 3, nightlyTotal: 1200, total: 1300 });
        compare({}, checkIn, checkOut, 2);
        assert.equal(frontend(simpleConfig()).getMinNights(checkIn), 3, `${zone} must retain the Friday arrival`);
      }
    }
  } finally {
    if (savedTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = savedTimezone;
  }
});

function bookingHandler(config, { overrides = {}, bookings = [] } = {}) {
  const fixedNow = Date.parse('2026-12-15T00:00:00Z');
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  const module = { exports: {} };
  const requests = [];
  const stripeRequests = [];
  const env = {
    SUPABASE_URL: 'https://database.invalid', SUPABASE_SERVICE_KEY: 'fake-key', PROPERTY_ID: 'property-test',
    STRIPE_SECRET_KEY: 'sk_test_fake',
  };
  const dependencies = {
    './pricing': require('../netlify/functions/pricing'),
    './site-config-loader': { loadSiteConfig: async () => structuredClone(config), getPropertyName: () => 'Glenhaven' },
  };
  vm.runInNewContext(read('netlify/functions/book.js'), {
    module, exports: module.exports, process: { env }, Date: FixedDate, Intl, URL, URLSearchParams, AbortSignal,
    console: quietConsole,
    require(name) { assert(Object.hasOwn(dependencies, name), 'Unexpected booking dependency'); return dependencies[name]; },
    fetch: async (input, options = {}) => {
      // Every request is mocked. No hold RPC, migration or external call is
      // permitted by this release's checkout contract.
      const url = new URL(String(input));
      requests.push({ url, options });
      if (url.origin === env.SUPABASE_URL) {
        assert.equal(url.searchParams.get('property_id'), 'eq.' + env.PROPERTY_ID);
        assert(['bookings', 'price_overrides'].includes(url.pathname.split('/').at(-1)), 'Only existing pricing/booking tables may be queried');
        if (url.pathname.endsWith('/bookings')) return { ok: true, json: async () => structuredClone(bookings) };
        return { ok: true, json: async () => Object.entries(overrides).map(([date, price]) => ({ date, price })) };
      }
      assert.equal(url.href, 'https://api.stripe.com/v1/checkout/sessions');
      stripeRequests.push({ params: new URLSearchParams(options.body), options });
      return { ok: true, json: async () => ({ id: 'cs_test_pricing1', url: 'https://checkout.stripe.com/c/pay/pricing-test' }) };
    },
  }, { filename: 'book.js' });
  return {
    requests,
    stripeRequests,
    invoke(checkIn, checkOut, guests = 2, payloadChanges = {}) {
      const price = serverPrice(config, checkIn, checkOut, guests, overrides);
      const nights = price?.nights ?? (Date.parse(checkOut) - Date.parse(checkIn)) / 86400000;
      return module.exports.handler({ httpMethod: 'POST', body: JSON.stringify({ checkIn, checkOut, guests, nights,
        guestName: 'Test Guest', email: 'guest@example.invalid', phone: '+61400000000', total: price?.total ?? 1000,
        ...payloadChanges }) });
    },
  };
}

test('checkout enforces the selected minimum stay before opening payment', async () => {
  const short = bookingHandler(simpleConfig());
  const rejected = await short.invoke('2027-02-05', '2027-02-07');
  assert.equal(rejected.statusCode, 400);
  assert.match(JSON.parse(rejected.body).error, /Minimum stay is 3 nights/);
  assert.equal(short.stripeRequests.length, 0);

  const simple = bookingHandler(simpleConfig());
  assert.equal((await simple.invoke('2026-12-25', '2026-12-28')).statusCode, 200);
  assert.equal(simple.stripeRequests.length, 1);
  assert.equal(simple.stripeRequests[0].params.get('line_items[0][price_data][unit_amount]'), '130000');

  const legacy = bookingHandler({});
  const peakRejected = await legacy.invoke('2026-12-25', '2026-12-28');
  assert.equal(peakRejected.statusCode, 400);
  assert.match(JSON.parse(peakRejected.body).error, /Minimum stay is 4 nights/);
  assert.equal(legacy.stripeRequests.length, 0);
});

test('normal legacy checkout keeps its existing price and provider flow', async () => {
  const legacy = bookingHandler({});
  const response = await legacy.invoke('2027-02-01', '2027-02-03');
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).success, true);
  assert.equal(JSON.parse(response.body).paymentLink, 'https://checkout.stripe.com/c/pay/pricing-test');
  assert.equal(legacy.stripeRequests.length, 1);
  assert.equal(legacy.stripeRequests[0].params.get('line_items[0][price_data][unit_amount]'), '79000');
  assert.equal(legacy.stripeRequests[0].params.get('line_items[0][price_data][currency]'), 'aud');
});

test('simple checkout charges the quoted whole-home total and respects date overrides', async () => {
  const simple = bookingHandler(simpleConfig(), { overrides: { '2027-02-05': 725 } });
  const response = await simple.invoke('2027-02-05', '2027-02-08', 8);
  assert.equal(JSON.parse(response.body).success, true);
  assert.equal(simple.stripeRequests.length, 1);
  assert.equal(simple.stripeRequests[0].params.get('line_items[0][price_data][unit_amount]'), '157500');
  assert.equal(simple.stripeRequests[0].params.get('metadata[cleaningFee]'), '100');
  assert.equal(simple.stripeRequests[0].params.get('metadata[total]'), '1575');
});

test('invalid simple configuration cannot create a Stripe session', async () => {
  const invalid = bookingHandler(simpleConfig({ weekendRate: 0 }));
  const response = await invalid.invoke('2027-02-05', '2027-02-08', 8);
  assert.equal(JSON.parse(response.body).success, false);
  assert.equal(invalid.stripeRequests.length, 0);
});

test('simple checkout rejects excess guests and changed quotes before payment', async () => {
  const tooMany = bookingHandler(simpleConfig());
  const guestResponse = await tooMany.invoke('2027-02-05', '2027-02-08', 9);
  assert.equal(JSON.parse(guestResponse.body).success, false);
  assert.equal(tooMany.stripeRequests.length, 0);
  const stale = bookingHandler(simpleConfig());
  const priceResponse = await stale.invoke('2027-02-05', '2027-02-08', 8, { total: 100 });
  assert.equal(JSON.parse(priceResponse.body).success, false);
  assert.equal(stale.stripeRequests.length, 0);
});

test('checkout calculates nights from dates for minimum enforcement and Stripe metadata', async () => {
  const tooShort = bookingHandler(simpleConfig());
  const rejected = await tooShort.invoke('2027-02-05', '2027-02-07', 8, { nights: 999 });
  assert.equal(JSON.parse(rejected.body).success, false);
  assert.match(JSON.parse(rejected.body).error, /Minimum stay is 3 nights/);
  assert.equal(tooShort.stripeRequests.length, 0);

  const valid = bookingHandler(simpleConfig());
  const response = await valid.invoke('2027-02-05', '2027-02-08', 8, { nights: 999 });
  assert.equal(JSON.parse(response.body).success, true);
  const params = valid.stripeRequests[0].params;
  assert.equal(params.get('metadata[nights]'), '3');
  assert.match(params.get('line_items[0][price_data][product_data][description]'), /^3 nights/);
  assert.doesNotMatch(params.get('line_items[0][price_data][product_data][description]'), /999/);
});

test('checkout does not require a browser-supplied night count', async () => {
  const legacy = bookingHandler({});
  const response = await legacy.invoke('2027-02-01', '2027-02-03', 2, { nights: undefined });
  assert.equal(JSON.parse(response.body).success, true);
  assert.equal(legacy.stripeRequests[0].params.get('metadata[nights]'), '2');
});

test('pricing checkout uses existing tables and never requires a hold RPC or new backend module', async () => {
  const simple = bookingHandler(simpleConfig());
  const response = await simple.invoke('2027-02-05', '2027-02-08', 8);
  assert.equal(JSON.parse(response.body).success, true);
  const databaseRequests = simple.requests.filter(request => request.url.origin === 'https://database.invalid');
  assert.deepEqual(databaseRequests.map(request => request.url.pathname), ['/rest/v1/bookings', '/rest/v1/price_overrides']);
  assert.equal(simple.requests.some(request => request.url.pathname.includes('/rpc/')), false);
});
