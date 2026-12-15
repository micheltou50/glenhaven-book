const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const previewHost = 'deploy-preview-123--glenhaven-book.netlify.app';
const readOnlyMessage = 'Preview settings are read-only. Save changes on the live website.';
const environment = {
  SUPABASE_URL: 'https://database.invalid', SUPABASE_SERVICE_KEY: 'fake-service-key',
  PROPERTY_ID: '11111111-1111-4111-8111-111111111111', ADMIN_PASSWORD: 'test-admin-password',
};
const config = { property: { name: 'Glenhaven' }, pricing: {
  mode: 'simple', weekdayRate: 300, weekendRate: 450, cleaningFee: 100,
  maxGuests: 8, minNights: { weekday: 2, weekend: 3 },
} };
const upsert = { overrides: [{ date: '2027-02-05', price: 725 }] };
const remove = { overrides: [{ date: '2027-02-05', price: null }] };

function fixture(filename) {
  const requests = [];
  const module = { exports: {} };
  const source = readFileSync(path.join(__dirname, '../netlify/functions', filename), 'utf8');
  vm.runInNewContext(source, {
    module, exports: module.exports, process: { env: { ...environment } },
    Date, URL, URLSearchParams, Buffer, AbortSignal,
    console: { log() {}, warn() {}, error() {} },
    require(name) { throw new Error('Unexpected dependency: ' + name); },
    fetch: async (input, options = {}) => {
      // There is no network fallback. All reads and writes stay inside this mock.
      const url = new URL(String(input));
      const method = options.method || 'GET';
      requests.push({ url, method, options });
      assert.equal(url.origin, environment.SUPABASE_URL);
      assert(['/rest/v1/site_config', '/rest/v1/price_overrides'].includes(url.pathname));
      assert.equal(url.pathname.includes('/rpc/'), false);
      let data = [];
      if (method === 'GET' && url.pathname.endsWith('/site_config')) {
        data = [{ config: structuredClone(config), updated_at: '2026-12-15T00:00:00Z' }];
      }
      if (method === 'GET' && url.pathname.endsWith('/price_overrides')) data = [{ date: '2027-02-05', price: 725 }];
      return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
    },
  }, { filename });
  return {
    requests,
    writes: () => requests.filter(request => !['GET', 'HEAD'].includes(request.method)),
    invoke({ method = 'POST', host = previewHost, body = filename === 'config.js' ? config : upsert,
      authenticated = true, hostHeader = 'host', headers = {} } = {}) {
      const requestHeaders = { [hostHeader]: host, ...headers };
      if (authenticated) requestHeaders['x-admin-password'] = typeof authenticated === 'string' ? authenticated : environment.ADMIN_PASSWORD;
      return module.exports.handler({ httpMethod: method, headers: requestHeaders,
        body: typeof body === 'string' ? body : JSON.stringify(body) });
    },
  };
}

function assertReadOnly(response) {
  assert.equal(response.statusCode, 403);
  assert.equal(JSON.parse(response.body).error, readOnlyMessage);
  assert.doesNotMatch(response.body, /fake-service-key|database\.invalid|test-admin-password/);
}

test('preview config and price-override reads remain available without admin authentication', async t => {
  for (const filename of ['config.js', 'price-overrides.js']) {
    await t.test(filename, async () => {
      const handler = fixture(filename);
      const response = await handler.invoke({ method: 'GET', authenticated: false });
      assert.equal(response.statusCode, 200);
      const body = JSON.parse(response.body);
      if (filename === 'config.js') {
        assert.equal(body.status, 'ok');
        assert.equal(body.config.pricing.weekdayRate, 300);
      } else {
        assert.equal(body.success, true);
        assert.deepEqual(body.overrides, [{ date: '2027-02-05', price: 725 }]);
      }
      assert.equal(handler.requests.length, 1);
      assert.equal(handler.writes().length, 0);
    });
  }
});

test('preview OPTIONS requests keep the existing CORS response and perform no database calls', async t => {
  for (const filename of ['config.js', 'price-overrides.js']) {
    await t.test(filename, async () => {
      const handler = fixture(filename);
      const response = await handler.invoke({ method: 'OPTIONS', authenticated: false });
      assert.equal(response.statusCode, 200);
      assert.equal(response.body, '');
      assert.equal(handler.requests.length, 0);
    });
  }
});

test('an authenticated preview config login probe succeeds without publishing settings', async () => {
  const handler = fixture('config.js');
  const response = await handler.invoke({ body: { _ping: true } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { success: true, ping: true });
  assert.equal(handler.requests.length, 0);
});

test('preview config writes and override upserts or removals are blocked before database changes', async t => {
  for (const [label, filename, body] of [
    ['published settings', 'config.js', config],
    ['nightly price upsert', 'price-overrides.js', upsert],
    ['nightly price removal', 'price-overrides.js', remove],
  ]) {
    await t.test(label, async () => {
      const handler = fixture(filename);
      assertReadOnly(await handler.invoke({ body }));
      assert.equal(handler.requests.length, 0);
      assert.equal(handler.writes().length, 0);
    });
  }
});

test('preview detection ignores hostname and header case and removes a numeric port', async t => {
  for (const filename of ['config.js', 'price-overrides.js']) {
    await t.test(filename, async () => {
      const handler = fixture(filename);
      assertReadOnly(await handler.invoke({ host: 'DEPLOY-PREVIEW-123--GLENHAVEN-BOOK.NETLIFY.APP:443', hostHeader: 'Host' }));
      assert.equal(handler.requests.length, 0);
    });
  }
});

test('preview write guards preserve admin authentication before revealing the read-only response', async t => {
  for (const filename of ['config.js', 'price-overrides.js']) {
    for (const authenticated of [false, 'incorrect-password']) {
      await t.test(filename + (authenticated ? ' wrong password' : ' missing password'), async () => {
        const handler = fixture(filename);
        const response = await handler.invoke({ authenticated });
        assert.equal(response.statusCode, 401);
        assert.equal(JSON.parse(response.body).error, 'Unauthorized');
        assert.equal(handler.requests.length, 0);
      });
    }
  }
  const ping = fixture('config.js');
  assert.equal((await ping.invoke({ body: { _ping: true }, authenticated: false })).statusCode, 401);
  assert.equal(ping.requests.length, 0);
});

test('direct HTTP DELETE on preview overrides is authenticated and blocked without database calls', async () => {
  const allowed = fixture('price-overrides.js');
  assertReadOnly(await allowed.invoke({ method: 'DELETE', body: remove }));
  assert.equal(allowed.requests.length, 0);
  const unauthenticated = fixture('price-overrides.js');
  assert.equal((await unauthenticated.invoke({ method: 'DELETE', authenticated: false })).statusCode, 401);
  assert.equal(unauthenticated.requests.length, 0);
});

test('both production hostnames retain authenticated config and override writes', async t => {
  for (const host of ['glenhaven.stayops.com.au', 'glenhaven-book.netlify.app']) {
    for (const [label, filename, body, method] of [
      ['config', 'config.js', config, 'POST'],
      ['price upsert', 'price-overrides.js', upsert, 'POST'],
      ['price removal', 'price-overrides.js', remove, 'DELETE'],
    ]) {
      await t.test(host + ' ' + label, async () => {
        const handler = fixture(filename);
        const response = await handler.invoke({ host, body });
        assert.equal(response.statusCode, 200);
        assert.equal(JSON.parse(response.body).success, true);
        assert.equal(handler.writes().length, 1);
        assert.equal(handler.writes()[0].method, method);
      });
    }
  }
});

test('production HTTP DELETE on overrides remains unsupported', async () => {
  const handler = fixture('price-overrides.js');
  const response = await handler.invoke({ method: 'DELETE', host: 'glenhaven-book.netlify.app' });
  assert.equal(response.statusCode, 405);
  assert.equal(handler.requests.length, 0);
});

test('unrelated domains and suffix lookalikes are not classified as Glenhaven previews', async t => {
  for (const host of ['preview--another-site.netlify.app',
    'preview--glenhaven-book.netlify.app.evil.invalid', 'notglenhaven-book.netlify.app']) {
    for (const filename of ['config.js', 'price-overrides.js']) {
      await t.test(host + ' ' + filename, async () => {
        const handler = fixture(filename);
        assert.equal((await handler.invoke({ host })).statusCode, 200);
        assert.equal(handler.writes().length, 1);
      });
    }
  }
});

test('only the routed Host determines the preview guard, not Origin or forwarded-host headers', async t => {
  for (const filename of ['config.js', 'price-overrides.js']) {
    await t.test(filename, async () => {
      const preview = fixture(filename);
      assertReadOnly(await preview.invoke({ headers: {
        origin: 'https://glenhaven.stayops.com.au', 'x-forwarded-host': 'glenhaven.stayops.com.au',
      } }));
      assert.equal(preview.requests.length, 0);
      const live = fixture(filename);
      const response = await live.invoke({ host: 'glenhaven.stayops.com.au', headers: {
        origin: 'https://' + previewHost, 'x-forwarded-host': previewHost,
      } });
      assert.equal(response.statusCode, 200);
      assert.equal(live.writes().length, 1);
    });
  }
});

test('malformed production JSON and invalid override shapes keep existing error handling', async t => {
  for (const filename of ['config.js', 'price-overrides.js']) {
    await t.test(filename, async () => {
      const handler = fixture(filename);
      const response = await handler.invoke({ host: 'glenhaven.stayops.com.au', body: '{not-json' });
      assert.equal(response.statusCode, 400);
      assert.equal(JSON.parse(response.body).error, 'Invalid JSON');
      assert.equal(handler.requests.length, 0);
    });
  }
  const malformed = fixture('price-overrides.js');
  const response = await malformed.invoke({ host: 'glenhaven-book.netlify.app', body: { overrides: 'not-an-array' } });
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error, 'overrides array required');
  assert.equal(malformed.requests.length, 0);
});

test('preview config still parses JSON for its login probe and rejects malformed JSON without writes', async () => {
  const handler = fixture('config.js');
  const response = await handler.invoke({ body: '{not-json' });
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error, 'Invalid JSON');
  assert.equal(handler.requests.length, 0);
});

test('preview override writes are blocked even before malformed payloads are parsed', async () => {
  const handler = fixture('price-overrides.js');
  assertReadOnly(await handler.invoke({ body: '{not-json' }));
  assert.equal(handler.requests.length, 0);
});

function bookingFixture() {
  const module = { exports: {} };
  const calls = { config: [], pricing: [], requests: [] };
  const pricing = require('../netlify/functions/pricing');
  const dependencies = {
    './site-config-loader': {
      async loadSiteConfig() { calls.config.push('load'); return structuredClone(config); },
      getPropertyName: () => 'Glenhaven',
    },
    './pricing': {
      calcServerPrice(args) { calls.pricing.push('price'); return pricing.calcServerPrice(args); },
      getServerMinNights(...args) { calls.pricing.push('minimum'); return pricing.getServerMinNights(...args); },
    },
  };
  vm.runInNewContext(readFileSync(path.join(__dirname, '../netlify/functions/book.js'), 'utf8'), {
    module, exports: module.exports,
    process: { env: { ...environment, STRIPE_SECRET_KEY: 'sk_test_fake' } },
    Date, URL, URLSearchParams, Buffer, AbortSignal,
    console: { log() {}, warn() {}, error() {} },
    require(name) {
      assert(Object.hasOwn(dependencies, name), 'Unexpected booking dependency');
      return dependencies[name];
    },
    fetch: async (...args) => {
      calls.requests.push(args);
      throw new Error('Preview booking must not contact a database or payment provider');
    },
  }, { filename: 'book.js' });
  return {
    calls,
    invoke(body, host) {
      return module.exports.handler({ httpMethod: 'POST', headers: { Host: host },
        body: typeof body === 'string' ? body : JSON.stringify(body) });
    },
  };
}

test('preview bookings reject valid and malformed payloads before config, pricing, database or provider calls', async t => {
  const booking = { checkIn: '2027-02-01', checkOut: '2027-02-03', nights: 2, guests: 2,
    guestName: 'Test Guest', email: 'guest@example.invalid', phone: '+61400000000', total: 700 };
  for (const host of [previewHost, 'DEPLOY-PREVIEW-123--GLENHAVEN-BOOK.NETLIFY.APP:443']) {
    for (const [label, body] of [['valid JSON', booking], ['invalid JSON', '{not-json']]) {
      await t.test(host + ' ' + label, async () => {
        const handler = bookingFixture();
        const response = await handler.invoke(body, host);
        assert.equal(response.statusCode, 403);
        assert.deepEqual(JSON.parse(response.body), { success: false,
          error: 'Preview bookings are disabled. Use the live website to book.' });
        assert.equal(handler.calls.config.length, 0);
        assert.equal(handler.calls.pricing.length, 0);
        assert.equal(handler.calls.requests.length, 0);
      });
    }
  }
});
