const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));

function publishedConfig() {
  return {
    property: { name: 'Glenhaven', guests: 8, ownerMetadata: { team: 'Keep this' } },
    pricing: {
      baseRate: 500, friSurcharge: 350, satSurcharge: 350,
      cleaningFee: 250, maxGuests: 8, baseGuests: 8, extraGuest: 0,
      peakPct: 0, lowPct: 0,
      minNights: { weekday: 1, weekend: 2, peak: 2, specialEvent: 3 },
      losDiscounts: { nights3: 0, nights5: 0, nights7: 0, nights14: 7 },
      holidayPrices: { '12-25': 850, '12-26': 850, '12-31': 850, '01-01': 850, '04-18': 480, '04-20': 480, '08-01': 660 },
      futureRules: { preserve: { currency: 'AUD' } },
    },
    colors: { primary: '#1a6640', accent: '#b45309', futureAccent: '#010203' },
    houseRules: { checkin: '3 PM', checkout: '10 AM', futureRules: { label: 'Keep this too' } },
    integrations: { unrelated: { enabled: true } },
  };
}

function makeDOM() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      let value = '';
      const listeners = new Map();
      const node = {
        get value() { return value; },
        set value(next) { value = String(next); },
        textContent: '', innerHTML: '', style: {}, dataset: {}, disabled: false,
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener(type, callback) {
          const callbacks = listeners.get(type) || [];
          callbacks.push(callback);
          listeners.set(type, callbacks);
        },
        dispatchEvent(event) {
          for (const callback of listeners.get(event.type) || []) callback.call(node, { target: node, ...event });
          return true;
        },
        querySelectorAll: () => [], focus() {}, setAttribute() {},
      };
      elements.set(id, node);
    }
    return elements.get(id);
  }
  return { element, getElementById: element, querySelectorAll: () => [], addEventListener() {} };
}

function loadAdmin(cfg = publishedConfig(), hostname = 'glenhaven.example') {
  const document = makeDOM();
  const requests = [], appliedConfigs = [];
  let activeConfig = null;
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const context = vm.createContext({
    document, Date, URL, URLSearchParams,
    location: { origin: 'https://' + hostname, hostname, search: '' },
    localStorage: storage, sessionStorage: storage,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 0, clearTimeout() {}, navigator: {},
    alert() {}, confirm: () => true,
    loadSiteConfig: async () => cfg, getSiteConfig: () => cfg,
    loadAvailability: async () => {}, isDateBlocked: () => false,
    deleteBooking() {}, getBookings: () => [], getBlocks: () => [], saveBlock() {}, deleteBlock() {},
    MiniCal: class { renderDays() {} },
    applySiteConfig(config) { activeConfig = config; appliedConfigs.push(clone(config)); },
    getNightlyRate(date) {
      const pricing = activeConfig?.pricing;
      if (!pricing) return 320;
      return pricing.baseRate + (date.getDay() === 5 ? pricing.friSurcharge : date.getDay() === 6 ? pricing.satSurcharge : 0);
    },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      if (url !== '/api/config' || options.method === 'POST') throw new Error('Unexpected request');
      return { ok: true, status: 200, json: async () => ({ status: 'ok', config: clone(cfg) }) };
    },
  });
  context.window = context;
  vm.runInContext(read('js/utils.js').replace(/^export /gm, ''), context);
  vm.runInContext(read('js/pages/admin.js').replace(/^import .*;\r?$/gm, ''), context, { filename: 'admin.js' });
  context.__config = clone(cfg);
  vm.runInContext('serverConfig = __config;', context);
  return { context, document, requests, appliedConfigs };
}

function selectSimple(app) {
  app.document.element('pPricingMode').value = 'simple';
  app.context.updatePricingControls();
}

function fillSimple(app, changes = {}) {
  const values = {
    pWeekdayRate: 500, pWeekendRate: 850, pSimpleCleaningFee: 250,
    pSimpleMaxGuests: 8, pSimpleMinWeekday: 1, pSimpleMinWeekend: 2,
    ...changes,
  };
  for (const [id, value] of Object.entries(values)) app.document.element(id).value = value;
}

function formPricing(app) {
  return clone(app.context.readPricingForm());
}

function visible(element) {
  return (element.textContent + ' ' + element.innerHTML).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
}

function fireInput(document, id, value) {
  const input = document.element(id);
  input.value = value;
  input.dispatchEvent({ type: 'input' });
}

test('loading published legacy rates prepares a 500/850 draft without activating or publishing it', () => {
  const cfg = publishedConfig();
  const original = clone(cfg);
  const app = loadAdmin(cfg);
  app.context.populatePricingForm(app.context.__config);
  assert.equal(app.document.element('pPricingMode').value, 'legacy');
  assert.equal(app.document.element('pWeekdayRate').value, '500');
  assert.equal(app.document.element('pWeekendRate').value, '850');
  assert.equal(app.document.element('pSimpleCleaningFee').value, '250');
  assert.equal(app.document.element('pSimpleMaxGuests').value, '8');
  assert.equal(app.document.element('pSimpleMinWeekday').value, '1');
  assert.equal(app.document.element('pSimpleMinWeekend').value, '2');
  assert.equal(app.document.element('pSimplePricing').disabled, true);
  assert.equal(app.document.element('pLegacyControls').disabled, false);
  assert.equal(formPricing(app).mode, 'legacy');
  assert.equal(app.requests.length, 0);
  assert.deepEqual(cfg, original);
});

test('differing Friday and Saturday rates require an explicit simple weekend rate', () => {
  const cfg = publishedConfig();
  cfg.pricing.satSurcharge = 400;
  const app = loadAdmin(cfg);
  app.context.populatePricingForm(app.context.__config);
  assert.equal(app.document.element('pWeekendRate').value, '');
  assert.match(visible(app.document.element('pWeekendConflict')), /Friday|Saturday|weekend/i);
  selectSimple(app);
  assert.throws(() => app.context.readPricingForm());
  app.document.element('pWeekendRate').value = '875';
  assert.equal(formPricing(app).weekendRate, 875);
});

test('an explicit simple selection preserves legacy pricing and unknown rules', () => {
  const cfg = publishedConfig();
  const app = loadAdmin(cfg);
  app.context.populatePricingForm(app.context.__config);
  selectSimple(app);
  fillSimple(app);
  const pricing = formPricing(app);
  assert.equal(pricing.mode, 'simple');
  assert.equal(pricing.weekdayRate, 500);
  assert.equal(pricing.weekendRate, 850);
  assert.equal(pricing.cleaningFee, 250);
  assert.equal(pricing.maxGuests, 8);
  assert.equal(pricing.minNights.weekday, 1);
  assert.equal(pricing.minNights.weekend, 2);
  for (const key of ['baseRate', 'friSurcharge', 'satSurcharge', 'baseGuests', 'extraGuest', 'peakPct', 'lowPct', 'holidayPrices', 'losDiscounts', 'futureRules']) {
    assert.deepEqual(pricing[key], cfg.pricing[key], `preserved ${key}`);
  }
  assert.equal(pricing.minNights.peak, 2);
  assert.equal(pricing.minNights.specialEvent, 3);
  assert.equal(app.document.element('pSimplePricing').disabled, false);
  assert.equal(app.document.element('pLegacyControls').disabled, true);
  assert.equal(app.requests.length, 0, 'selecting a draft does not publish');
});

test('switching back after a simple-pricing reload restores the original legacy snapshot', () => {
  const original = publishedConfig();
  const app = loadAdmin(original);
  app.context.populateForm(app.context.__config);
  app.document.element('pPricingMode').value = 'simple';
  app.context.window.changePricingMode();
  fillSimple(app, {
    pSimpleCleaningFee: 300, pSimpleMaxGuests: 6,
    pSimpleMinWeekday: 3, pSimpleMinWeekend: 4,
  });
  const simpleConfig = clone(app.context.readForm());
  const simple = simpleConfig.pricing;
  assert.equal(simple.cleaningFee, 300);
  assert.equal(simple.maxGuests, 6);
  assert.equal(simple.minNights.weekday, 3);
  assert.equal(simple.minNights.weekend, 4);
  assert.equal(simpleConfig.property.guests, 6);
  const snapshot = simple.legacySnapshot;
  assert.ok(snapshot, 'the original rules are durably saved before simple values replace shared fields');
  assert.equal(snapshot.cleaningFee, 250);
  assert.equal(snapshot.maxGuests, 8);
  assert.equal(snapshot.minNights.weekday, 1);
  assert.equal(snapshot.minNights.weekend, 2);
  assert.equal(snapshot.baseRate, 500);
  assert.equal(snapshot.friSurcharge, 350);
  assert.equal(snapshot.satSurcharge, 350);
  assert.deepEqual(simple.futureRules, original.pricing.futureRules);
  assert.deepEqual(snapshot.holidayPrices, original.pricing.holidayPrices);
  assert.equal(snapshot.minNights.specialEvent, 3);

  const reloaded = loadAdmin(simpleConfig);
  reloaded.context.populateForm(reloaded.context.__config);
  reloaded.document.element('pPricingMode').value = 'legacy';
  reloaded.context.window.changePricingMode();
  const restored = clone(reloaded.context.readForm());
  assert.equal(restored.pricing.mode, 'legacy');
  assert.equal(restored.pricing.cleaningFee, 250);
  assert.equal(restored.pricing.maxGuests, 8);
  assert.equal(restored.property.guests, 8);
  assert.equal(restored.pricing.minNights.weekday, 1);
  assert.equal(restored.pricing.minNights.weekend, 2);
  assert.equal(restored.pricing.baseRate, 500);
  assert.equal(restored.pricing.friSurcharge, 350);
  assert.equal(restored.pricing.satSurcharge, 350);
  assert.deepEqual(restored.pricing.futureRules, original.pricing.futureRules);
  assert.deepEqual(restored.pricing.holidayPrices, original.pricing.holidayPrices);
  assert.equal(restored.pricing.minNights.specialEvent, 3);
  assert.equal(app.requests.length + reloaded.requests.length, 0);
});

test('simple pricing rejects invalid amounts, guest capacities and minimum nights', () => {
  const app = loadAdmin();
  app.context.populatePricingForm(app.context.__config);
  selectSimple(app);
  for (const [id, value] of [
    ['pWeekdayRate', '0'], ['pWeekdayRate', '-1'], ['pWeekdayRate', 'Infinity'],
    ['pWeekendRate', '0'], ['pWeekendRate', '-850'], ['pSimpleCleaningFee', '-1'],
    ['pSimpleMaxGuests', '0'], ['pSimpleMaxGuests', '1.5'],
    ['pSimpleMinWeekday', '0'], ['pSimpleMinWeekday', '1.5'], ['pSimpleMinWeekday', '366'],
    ['pSimpleMinWeekend', '0'], ['pSimpleMinWeekend', '2.5'], ['pSimpleMinWeekend', '366'],
  ]) {
    fillSimple(app, { [id]: value });
    assert.throws(() => app.context.readPricingForm(), `${id}=${value} is rejected`);
  }
  fillSimple(app, { pSimpleCleaningFee: 0 });
  assert.equal(formPricing(app).cleaningFee, 0, 'zero cleaning fee is allowed');
});

test('simple draft explains displaced holiday and peak rules and shows complete-stay examples', () => {
  const app = loadAdmin();
  app.context.populatePricingForm(app.context.__config);
  selectSimple(app);
  fillSimple(app);
  app.context.updatePricingControls();
  const warning = visible(app.document.element('pSimpleWarning'));
  assert.match(warning, /850/);
  assert.match(warning, /480/);
  assert.match(warning, /December[–-]January[^.]*2\s+nights/i);
  assert.doesNotMatch(warning, /10%\s+winter|winter[^.]*10%|low[- ]season[^.]*-10%/i);
  const examples = visible(app.document.element('pSimpleExamples'));
  assert.match(examples, /1,250/);
  assert.match(examples, /1,950/);
});

test('legacy controls remain editable with their existing field IDs', () => {
  const cfg = publishedConfig();
  const app = loadAdmin(cfg);
  app.context.populatePricingForm(app.context.__config);
  assert.equal(app.document.element('pBaseRate').value, '500');
  assert.equal(app.document.element('pFriSurcharge').value, '350');
  assert.equal(app.document.element('pSatSurcharge').value, '350');
  assert.equal(app.document.element('pGoodFri').value, '480');
  app.document.element('pBaseRate').value = '600';
  app.document.element('pFriSurcharge').value = '300';
  const pricing = formPricing(app);
  assert.equal(pricing.mode, 'legacy');
  assert.equal(pricing.baseRate, 600);
  assert.equal(pricing.friSurcharge, 300);
  assert.equal(pricing.holidayPrices['08-01'], 660);
  assert.deepEqual(pricing.futureRules, cfg.pricing.futureRules);
});

test('reloading pricing clears previous stay discounts when the next configuration explicitly disables them', () => {
  const first = publishedConfig();
  first.pricing.losDiscounts = { nights3: 35, nights5: 45, nights7: 55 };
  const next = publishedConfig();
  next.pricing.losDiscounts = { nights3: null, nights5: null, nights7: null };
  const app = loadAdmin(first);
  app.context.populatePricingForm(app.context.__config);
  app.context.__next = clone(next);
  app.context.populatePricingForm(app.context.__next);
  const fresh = loadAdmin(next);
  fresh.context.populatePricingForm(fresh.context.__config);
  const ids = ['pLos3', 'pLos5', 'pLos7'];
  assert.deepEqual(ids.map(id => app.document.element(id).value), ids.map(id => fresh.document.element(id).value));
  assert.deepEqual(ids.map(id => app.document.element(id).value), ['', '', '']);
  assert.notDeepEqual(ids.map(id => app.document.element(id).value), ['35', '45', '55']);
});

test('the full form keeps property capacity in sync with an explicit simple capacity change', () => {
  const app = loadAdmin();
  app.context.populatePricingForm(app.context.__config);
  app.document.element('eMaxGuests').value = '8';
  selectSimple(app);
  fillSimple(app, { pSimpleMaxGuests: 6 });
  const result = clone(app.context.readForm());
  assert.equal(result.pricing.maxGuests, 6);
  assert.equal(result.property.guests, 6);
  assert.equal(app.requests.length, 0);
});

test('capacity input events keep General and simple pricing in sync in both directions', () => {
  const app = loadAdmin();
  app.context.populateForm(app.context.__config);
  app.document.element('pPricingMode').value = 'simple';
  app.context.window.changePricingMode();

  fireInput(app.document, 'eMaxGuests', '4');
  assert.equal(app.document.element('pSimpleMaxGuests').value, '4');
  let config = clone(app.context.readForm());
  assert.equal(config.pricing.maxGuests, 4);
  assert.equal(config.property.guests, 4);

  fireInput(app.document, 'pSimpleMaxGuests', '6');
  assert.equal(app.document.element('eMaxGuests').value, '6');
  config = clone(app.context.readForm());
  assert.equal(config.pricing.maxGuests, 6);
  assert.equal(config.property.guests, 6);
  assert.equal(app.requests.length, 0, 'editing either field only changes the unpublished draft');
});

test('reading the full form preserves unknown configuration recursively', () => {
  const cfg = publishedConfig();
  const app = loadAdmin(cfg);
  app.context.populatePricingForm(app.context.__config);
  selectSimple(app);
  fillSimple(app);
  const result = clone(app.context.readForm());
  assert.deepEqual(result.integrations, cfg.integrations);
  assert.deepEqual(result.property.ownerMetadata, cfg.property.ownerMetadata);
  assert.deepEqual(result.houseRules.futureRules, cfg.houseRules.futureRules);
  assert.equal(result.colors.futureAccent, '#010203');
  assert.deepEqual(result.pricing.futureRules, cfg.pricing.futureRules);
  assert.equal(result.pricing.holidayPrices['08-01'], 660);
  assert.equal(result.pricing.minNights.specialEvent, 3);
  assert.equal(result.pricing.mode, 'simple');
  assert.equal(app.requests.length, 0);
});

test('pricing calendar uses Sydney calendar dates and the loaded published rates', async () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'Australia/Sydney';
  try {
    const app = loadAdmin();
    await app.context.fetchServerConfig();
    assert.ok(app.appliedConfigs.length, 'loaded site configuration reaches the pricing engine');
    app.context.__bookings = [{ checkIn: '2027-01-02', checkOut: '2027-01-04', status: 'confirmed' }];
    vm.runInContext("allBK = __bookings; pcMonth = new Date(2027, 0, 1); pcOverrides = {'2027-01-01': 999}; pcOverridesLoaded = true;", app.context);
    await app.context.renderPricingCal();
    const booked = clone(vm.runInContext('pcBookedDates', app.context));
    assert.deepEqual(Object.keys(booked).sort(), ['2027-01-02', '2027-01-03']);
    const html = app.document.element('pcGrid').innerHTML;
    assert.doesNotMatch(html, /2026-12-31/);
    assert.match(html, /pcSelectDate\('2027-01-01',\s*850\)/);
    assert.match(html, /<div class="pc-d">1<\/div>\s*<div class="pc-p">\$999<\/div>/);
    assert.match(html, /pcSelectDate\('2027-01-04',\s*500\)/);
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('admin and booking named imports resolve against the isolated release modules', () => {
  const declaredExports = filename => {
    const text = fs.readFileSync(filename, 'utf8');
    const names = new Set([...text.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)].map(match => match[1]));
    for (const match of text.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
      for (const entry of match[1].split(',')) {
        const parts = entry.trim().split(/\s+as\s+/);
        if (parts[0]) names.add(parts.at(-1).trim());
      }
    }
    return names;
  };
  const visited = new Set();
  function check(filename) {
    if (visited.has(filename)) return;
    visited.add(filename);
    const text = fs.readFileSync(filename, 'utf8');
    for (const match of text.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      if (!match[2].startsWith('.')) continue;
      const dependency = path.resolve(path.dirname(filename), match[2]);
      assert.ok(fs.existsSync(dependency), `${path.relative(root, filename)} dependency ${match[2]} exists`);
      const available = declaredExports(dependency);
      for (const entry of match[1].split(',')) {
        const imported = entry.trim().split(/\s+as\s+/)[0];
        if (!imported) continue;
        assert.ok(available.has(imported), `${path.relative(root, filename)} imports ${imported}, which ${path.relative(root, dependency)} must export`);
        if (dependency === path.join(root, 'js/availability.js')) {
          assert.notEqual(imported, 'isAvailabilityReady', 'the pricing release uses the deployed availability module without adding readiness dependencies');
        }
      }
      check(dependency);
    }
  }
  check(path.join(root, 'js/pages/admin.js'));
  check(path.join(root, 'js/pages/booking.js'));
  assert.ok(!declaredExports(path.join(root, 'js/availability.js')).has('isAvailabilityReady'));
});

test('deployment previews show read-only pricing and never submit settings or date overrides', async () => {
  const app = loadAdmin(publishedConfig(), 'DEPLOY-PREVIEW-3--GLENHAVEN-BOOK.NETLIFY.APP');
  app.context.populateForm(app.context.__config);
  selectSimple(app);
  fillSimple(app, { pWeekdayRate: 610, pWeekendRate: 730 });
  app.context.updatePricingControls();
  assert.match(app.document.element('pPricingStatus').textContent, /Preview only/);
  await app.context.publishChanges();
  await app.context.pcSaveOverride();
  await app.context.pcClearOverride();
  assert.equal(app.requests.length, 0);
  assert.match(app.document.element('statusText').textContent, /Preview only/);
});
