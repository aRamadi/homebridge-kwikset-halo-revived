const { test, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const hap = require(process.env.HAP || 'hap-nodejs');
const constants = require('../dist/const');
Object.assign(constants, { MIN_RETRY_DELAY: 50, CONFIRM_POLLS: [], CONFIRM_TIMEOUT: 150, COMMAND_TIMEOUT: 1000 });
const { KwiksetClient, ConfigurationError } = require('../dist/kwikset');
const { KwiksetHaloPlatform } = require('../dist/platform');

const crashes = [];
process.on('unhandledRejection', (err) => crashes.push(err));
after(() => assert.deepStrictEqual(crashes, []));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(`timed out: ${check}`);
};
const jwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64')}.s`;
const token = (n = 1) => jwt({ email: 'me@example.com', exp: Date.now() / 1000 + 3600, iat: Date.now() / 1000, n });

const logger = () => {
  const lines = [];
  const add = (level) => (...args) => lines.push(`${level} ${args.join(' ')}`);
  return { lines, info: add('info'), warn: add('warn'), error: add('error'), debug: add('debug') };
};
const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const [status, json] = handler(req, body ? JSON.parse(body) : undefined);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    });
    server.listen(0, () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }));
  });
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** A pretend Amazon Cognito. */
const cognito = async (options = {}) => {
  const state = { sent: 0, passwords: 0, refreshes: 0, code: '123456', ...options };
  const signedIn = (refresh) => [200, {
    AuthenticationResult: { IdToken: token(), AccessToken: token(), ...(refresh ? { RefreshToken: 'refresh-1' } : {}) },
  }];
  const refuse = (message) => [400, { __type: 'NotAuthorizedException', message }];
  const server = await listen((req, body) => {
    const action = req.headers['x-amz-target'].split('.')[1];
    if (action === 'InitiateAuth' && body.AuthFlow === 'REFRESH_TOKEN_AUTH') {
      state.refreshes++;
      return state.refreshFails ? refuse('Refresh Token has expired') : signedIn();
    }
    if (action === 'InitiateAuth') {
      return [200, {
        ChallengeName: 'PASSWORD_VERIFIER',
        ChallengeParameters: { USER_ID_FOR_SRP: 'u', SRP_B: 'abcdef12', SALT: 'ab12', SECRET_BLOCK: 'AAAA' },
      }];
    }
    if (body.ChallengeName === 'PASSWORD_VERIFIER') {
      state.passwords++;
      if (state.wrongPassword) return refuse('Incorrect username or password.');
      return state.noMfa ? signedIn(true) : [200, { ChallengeName: 'CUSTOM_CHALLENGE', Session: 's', ChallengeParameters: {} }];
    }
    const answer = body.ChallengeResponses.ANSWER;
    if (answer.includes('generateCode')) {
      state.sent++;
      return [200, { ChallengeName: 'CUSTOM_CHALLENGE', Session: 's', ChallengeParameters: {} }];
    }
    return answer.endsWith(`code:${state.code}`) ? signedIn(true) : refuse('Incorrect code.');
  });
  return { state, ...server };
};

const storage = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kwikset-'));
const makeClient = (auth, log, extra = {}) =>
  new KwiksetClient(log, {
    email: 'me@example.com', password: 'secret', mfaPort: 47279,
    savePath: path.join(storage(), 'login.json'), authEndpoint: auth.url, ...extra,
  });
const enter = (port, code) =>
  fetch(`http://127.0.0.1:${port}/submitmfa`, { method: 'POST', body: new URLSearchParams({ code }) });

test('signs in with a two-factor code, survives a wrong one and never logs them', async () => {
  const auth = await cognito();
  const log = logger();
  const mfaPort = await freePort();
  const savePath = path.join(storage(), 'login.json');
  const client = makeClient(auth, log, { mfaPort, savePath });
  const login = client.login();
  await until(() => auth.state.sent === 1 && log.lines.some((l) => l.includes(`:${mfaPort}`)));

  assert.strictEqual((await enter(mfaPort, 'abc')).status, 400);
  assert.strictEqual((await enter(mfaPort, '999999')).status, 400);
  assert.strictEqual(auth.state.sent, 2);
  const good = await enter(mfaPort, '123456');
  assert.match(await good.text(), /Successfully/);
  await login;

  assert.ok(client.getIdToken());
  assert.strictEqual(JSON.parse(fs.readFileSync(savePath)).refreshToken, 'refresh-1');
  assert.strictEqual(fs.statSync(savePath).mode & 0o777, 0o600);
  await assert.rejects(enter(mfaPort, '123456'));
  const all = log.lines.join('\n');
  for (const secret of ['999999', '123456', 'secret', 'refresh-1']) assert.ok(!all.includes(secret), secret);
  client.stop();
  auth.close();
});

test('a busy port for the two-factor page is reported and no code is sent', async () => {
  const auth = await cognito();
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, resolve));
  const client = makeClient(auth, logger(), { mfaPort: blocker.address().port });
  await assert.rejects(client.login(), ConfigurationError);
  assert.strictEqual(auth.state.sent, 0);
  client.stop();
  blocker.close();
  auth.close();
});

test('stopping while waiting for a code closes the page', async () => {
  const auth = await cognito();
  const mfaPort = await freePort();
  const client = makeClient(auth, logger(), { mfaPort });
  const login = client.login();
  await until(() => auth.state.sent === 1);
  await sleep(50);
  client.stop();
  await login;
  await assert.rejects(enter(mfaPort, '123456'));
  auth.close();
});

test('uses the saved login, and makes its file private', async () => {
  const auth = await cognito();
  const savePath = path.join(storage(), 'login.json');
  fs.writeFileSync(savePath, JSON.stringify({ idToken: token(), accessToken: token(), refreshToken: 'old' }), { mode: 0o644 });
  const client = makeClient(auth, logger(), { savePath });
  await client.login();
  assert.deepStrictEqual([auth.state.refreshes, auth.state.passwords, auth.state.sent], [1, 0, 0]);
  assert.strictEqual(fs.statSync(savePath).mode & 0o777, 0o600);
  assert.strictEqual(JSON.parse(fs.readFileSync(savePath)).refreshToken, 'old');
  client.stop();
  auth.close();
});

test('without internet the saved login is kept and no code is requested', async () => {
  const savePath = path.join(storage(), 'login.json');
  const saved = JSON.stringify({ idToken: token(), accessToken: token(), refreshToken: 'old' });
  fs.writeFileSync(savePath, saved);
  const client = makeClient({ url: 'http://127.0.0.1:1' }, logger(), { savePath });
  await assert.rejects(client.login(), (err) => !(err instanceof ConfigurationError));
  assert.strictEqual(fs.readFileSync(savePath, 'utf8'), saved);
  client.stop();
});

test('an expired or damaged saved login leads to a new sign-in', async () => {
  for (const content of [JSON.stringify({ idToken: token(), refreshToken: 'old' }), '{broken', 'null']) {
    const auth = await cognito({ noMfa: true, refreshFails: true });
    const savePath = path.join(storage(), 'login.json');
    fs.writeFileSync(savePath, content);
    const client = makeClient(auth, logger(), { savePath });
    await client.login();
    assert.ok(client.getIdToken());
    client.stop();
    auth.close();
  }
});

test('a wrong password is a settings problem', async () => {
  const auth = await cognito({ wrongPassword: true });
  const client = makeClient(auth, logger());
  await assert.rejects(client.login(), ConfigurationError);
  client.stop();
  auth.close();
});

test('a refused token is renewed once and the request repeated', async () => {
  const auth = await cognito({ noMfa: true });
  let calls = 0;
  const api = await listen(() => (++calls === 1 ? [401, {}] : [200, { data: 'ok' }]));
  const client = makeClient(auth, logger(), { apiUrl: api.url });
  await client.login();
  assert.deepStrictEqual(await client.request('x'), { data: 'ok' });
  assert.strictEqual(auth.state.refreshes, 1);
  client.stop();
  auth.close();
  api.close();
});

// --- platform and lock, with a pretend client ---

const { Characteristic: C, Service } = hap;
class Accessory {
  constructor(name, uuid) {
    Object.assign(this, { displayName: name, UUID: uuid, context: {}, services: [new Service.AccessoryInformation()] });
  }
  getService(type) { return this.services.find((s) => s.UUID === type.UUID); }
  addService(Type) { const s = new Type(this.displayName); this.services.push(s); return s; }
}
const LOCK = { deviceid: 'lock-1', devicename: 'Test Lock', modelnumber: 'HALO', batterypercentage: 80 };

const setup = async ({ config = {}, cached = [], devices = [LOCK], homes = [{ homeid: 'h', homename: 'Home' }] } = {}) => {
  const log = logger();
  const api = Object.assign(new EventEmitter(), {
    hap, platformAccessory: Accessory, user: { storagePath: storage }, added: [], removed: [],
    registerPlatformAccessories: (p, n, list) => api.added.push(...list),
    unregisterPlatformAccessories: (p, n, list) => api.removed.push(...list),
    updatePlatformAccessories: () => {},
  });
  const kwikset = { devices, homes, status: 'Locked', commands: [], down: false, refuse: false, logins: 0 };
  const original = { login: KwiksetClient.prototype.login, request: KwiksetClient.prototype.request };
  let id;
  KwiksetClient.prototype.login = async function () {
    kwikset.logins++;
    if (kwikset.down) throw new Error('fetch failed');
    this.credentials = { idToken: token(), refreshToken: 'r' };
  };
  KwiksetClient.prototype.request = async (url, method, body) => {
    if (kwikset.down) throw new Error('fetch failed');
    if (method === 'PATCH') {
      if (kwikset.refuse) throw new Error('Kwikset answered HTTP 500');
      kwikset.commands.push(body.action);
      return {};
    }
    if (url.includes('/me/homes')) return { data: kwikset.homes };
    if (url.includes('/devices_v2/')) return { data: [{ doorstatus: kwikset.status, batterypercentage: 30, serialnumber: 'S1' }] };
    return { data: kwikset.devices };
  };
  const platform = new KwiksetHaloPlatform(log, {
    email: 'me@example.com', password: 'secret', homeName: 'Home', realtimeUpdates: false, ...config,
  }, api);
  for (const device of cached) {
    const accessory = new Accessory(device.devicename, hap.uuid.generate(device.deviceid));
    accessory.context.device = device;
    platform.configureAccessory(accessory);
  }
  return {
    log, api, kwikset, platform,
    launch: () => api.emit('didFinishLaunching'),
    stop: () => { api.emit('shutdown'); Object.assign(KwiksetClient.prototype, original); },
    service: () => platform.accessories[0].getService(Service.LockMechanism),
    handler: () => platform.locks.get('lock-1'),
  };
};
const read = (service, type) => service.getCharacteristic(type).handleGetRequest();
const write = (service, value) => service.getCharacteristic(C.LockTargetState).handleSetRequest(value);
const value = (service, type) => service.getCharacteristic(type).value;

test('bad settings are reported without crashing', async () => {
  for (const config of [
    { email: undefined }, { email: 5 }, { password: 7 }, { homeName: {} }, { mfaPort: 'abc' }, { mfaPort: 80 }, { mfaPort: 99999 },
  ]) {
    const t = await setup({ config, cached: [LOCK] });
    t.launch();
    assert.ok(t.log.lines.some((l) => l.startsWith('error Check the plugin settings')), JSON.stringify(config));
    assert.strictEqual(t.kwikset.logins, 0);
    await assert.rejects(read(t.service(), C.LockCurrentState));
    await assert.rejects(write(t.service(), 1));
    t.stop();
  }
});

test('adds a lock and shows its state and battery', async () => {
  const t = await setup();
  t.launch();
  await until(() => t.api.added.length === 1 && value(t.service(), C.LockCurrentState) === 1);
  assert.strictEqual(await read(t.service(), C.LockCurrentState), 1);
  assert.strictEqual(await read(t.service(), C.LockTargetState), 1);
  const battery = t.platform.accessories[0].getService(Service.Battery);
  assert.deepStrictEqual([value(battery, C.BatteryLevel), value(battery, C.StatusLowBattery)], [30, 1]);
  t.stop();
});

test('keeps trying when there is no internet at the start', async () => {
  const t = await setup({ cached: [LOCK] });
  t.kwikset.down = true;
  t.launch();
  await assert.rejects(read(t.service(), C.LockCurrentState));
  await until(() => t.kwikset.logins >= 2);
  t.kwikset.down = false;
  await until(() => value(t.service(), C.LockCurrentState) === 1);
  assert.deepStrictEqual([t.api.added.length, t.api.removed.length], [0, 0]);
  t.stop();
});

test('an empty or broken answer does not remove the lock', async () => {
  for (const change of [{ devices: [] }, { devices: undefined }, { homes: [] }, { homes: undefined }]) {
    const t = await setup({ cached: [LOCK] });
    Object.assign(t.kwikset, change);
    t.launch();
    await sleep(80);
    assert.deepStrictEqual([t.api.removed.length, t.platform.accessories.length], [0, 1], JSON.stringify(change));
    t.stop();
  }
});

test('a lock that left the home is removed, the others stay', async () => {
  const t = await setup({ cached: [LOCK, { deviceid: 'lock-2', devicename: 'Back Door' }] });
  t.launch();
  await until(() => t.api.removed.length === 1);
  assert.strictEqual(t.api.removed[0].displayName, 'Back Door');
  assert.deepStrictEqual(t.platform.accessories.map((a) => a.displayName), ['Test Lock']);
  t.stop();
});

test('the wrong home name is reported once with the right names', async () => {
  const t = await setup({ config: { homeName: 'Hoem' } });
  t.launch();
  await sleep(120);
  assert.strictEqual(t.log.lines.filter((l) => l.startsWith('error')).length, 1);
  assert.ok(t.log.lines.some((l) => l.includes('"Home"')));
  t.stop();
});

test('shows locked only after the lock reports it', async () => {
  const t = await setup();
  t.kwikset.status = 'Unlocked';
  t.launch();
  await until(() => t.api.added.length && value(t.service(), C.LockCurrentState) === 0);
  await write(t.service(), 1);
  assert.deepStrictEqual(t.kwikset.commands, ['lock']);
  assert.strictEqual(value(t.service(), C.LockCurrentState), 0);
  await t.handler().poll();
  assert.strictEqual(await read(t.service(), C.LockTargetState), 1);
  t.handler().handlePushUpdate({ deviceid: 'lock-1', devicestatus: 'Locked' });
  assert.strictEqual(value(t.service(), C.LockCurrentState), 1);
  await sleep(200);
  assert.ok(!t.log.lines.some((l) => l.includes('did not report')));
  t.stop();
});

test('goes back to the real state when the lock never moves', async () => {
  const t = await setup();
  t.kwikset.status = 'Unlocked';
  t.launch();
  await until(() => t.api.added.length && value(t.service(), C.LockCurrentState) === 0);
  await write(t.service(), 1);
  await until(() => t.log.lines.some((l) => l.includes('did not report that it is locked')));
  assert.deepStrictEqual([value(t.service(), C.LockCurrentState), value(t.service(), C.LockTargetState)], [0, 0]);
  t.stop();
});

test('a refused command is an error in HomeKit and keeps the real state', async () => {
  const t = await setup();
  t.launch();
  await until(() => t.api.added.length && value(t.service(), C.LockCurrentState) === 1);
  t.kwikset.refuse = true;
  await assert.rejects(write(t.service(), 0));
  assert.deepStrictEqual([await read(t.service(), C.LockCurrentState), await read(t.service(), C.LockTargetState)], [1, 1]);
  t.stop();
});

test('an outage shows No Response and is logged once', async () => {
  const t = await setup();
  t.launch();
  await until(() => t.api.added.length && value(t.service(), C.LockCurrentState) === 1);
  t.kwikset.down = true;
  await t.handler().poll();
  await t.handler().poll();
  assert.strictEqual(await read(t.service(), C.LockCurrentState), 1);
  t.handler().lastSeen -= 10 * 60 * 1000;
  await assert.rejects(read(t.service(), C.LockCurrentState));
  t.kwikset.down = false;
  await t.handler().poll();
  assert.strictEqual(await read(t.service(), C.LockCurrentState), 1);
  assert.strictEqual(t.log.lines.filter((l) => l.startsWith('warn Failed to poll')).length, 1);
  t.stop();
});
