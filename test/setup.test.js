import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.js';

test('the CLI uses the configured IPv6 bind address and normalized admin token', async t => {
  const server = createServer((req, res) => {
    const authorized = req.headers.authorization === 'Bearer fixture-token';
    res.writeHead(authorized ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(authorized ? { reachable: true } : { error: 'Unauthorized' }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '::1', resolve));
  t.after(() => server.close());
  const cwd = mkdtempSync(join(tmpdir(), 'mia-operator-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'handoff.config.json'), JSON.stringify({
    port: server.address().port, bindHost: '::1', auth: { adminToken: ' fixture-token ' },
  }));
  const cli = new URL('../src/cli.js', import.meta.url).pathname;
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'status', 'meeting'], { cwd, env: {} });
  assert.deepEqual(JSON.parse(stdout), { reachable: true });
});

test('staged setup creates one private file with shared phone routing and stable tokens', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'mia-setup-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = new URL('../', import.meta.url);
  for (const name of ['src', 'handoff.config.example.json', 'routes.staged.example.json']) {
    const source = new URL(name, root);
    if (existsSync(source)) cpSync(source, join(cwd, name), { recursive: true });
  }
  const run = (...args) => execFileSync(process.execPath, ['src/cli.js', ...args], { cwd, env: {} });
  run('setup', '--staged');
  const file = join(cwd, 'handoff.config.json');
  const original = readFileSync(file, 'utf8');
  const config = JSON.parse(original);
  assert.equal(existsSync(join(cwd, '.env')), false);
  assert.equal(existsSync(join(cwd, 'routes.json')), false);
  assert.notEqual(config.auth.adminToken, config.auth.toolToken);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  run('setup');
  assert.equal(readFileSync(file, 'utf8'), original);

  config.publicBaseUrl = 'https://handoff.example';
  config.meetstream.apiKey = 'fixture';
  config.slack.webhookUrl = 'https://hooks.slack.com/services/A/B/C';
  Object.assign(config.twilio, {
    accountSid: 'AC' + '0'.repeat(32), authToken: 'fixture', voiceFrom: '+15550001000',
    whatsappFrom: '+15550001002', responderNumber: '+15550001001',
  });
  config.routing.recipients.support_whatsapp.contentSid = 'HX' + '0'.repeat(32);
  config.routing.recipients.support_whatsapp.templateDefaults = true;
  writeFileSync(file, JSON.stringify(config));
  const loaded = loadConfig({ MIA_CONFIG_FILE: file });
  const stages = loaded.policy.triggers.blocker_question.stages.map(stage => loaded.routes[stage.route]);
  assert.deepEqual(stages.map(route => route.channel), ['slack', 'whatsapp', 'voice']);
  assert.equal(stages[1].to, config.twilio.responderNumber);
  assert.equal(stages[1].templateDefaults, true);
  assert.equal(stages[2].to, config.twilio.responderNumber);
  assert.equal(loaded.agentId, undefined);
  assert.equal(loaded.adminToken, config.auth.adminToken);
});
