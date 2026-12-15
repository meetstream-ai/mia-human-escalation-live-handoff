import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { defaultConfigFile, loadConfig, loadLegacyEnv, operatorSettings } from './config.js';

async function request(path, method = 'GET', body, print = result => console.log(JSON.stringify(result, null, 2))) {
  const { port, bindHost, adminToken } = operatorSettings(process.env);
  const host = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost === '::' ? '::1' : bindHost;
  const url = 'http://' + (isIPv6(host) ? '[' + host + ']' : host) + ':' + port + path;
  const response = await fetch(url, {
    method, signal: AbortSignal.timeout(20000), redirect: 'error',
    headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Service returned HTTP ' + response.status);
  print(result);
}

function printTimeline({ incidents }) {
  if (!incidents.length) console.log('No escalation incidents for this meeting.');
  for (const { incident_key, state, timeline } of incidents) {
    console.log(`${incident_key} (${state.replaceAll('_', ' ')})`);
    if (!timeline.length) console.log('  No timeline events recorded.');
    for (const { at, kind, route, source, detail } of timeline) {
      const title = kind[0].toUpperCase() + kind.slice(1).replaceAll('_', ' ');
      const event = [title, route, source, detail?.replaceAll('_', ' ')].filter(Boolean).join(' · ');
      console.log(`  ${new Date(at).toISOString()}  ${event}`);
    }
  }
}

function initialize(file, content) {
  try {
    writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    console.log('Created ' + file);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('Using existing ' + file);
  }
}

function setup(staged) {
  const file = process.env.MIA_CONFIG_FILE || defaultConfigFile;
  if (existsSync(file)) {
    console.log('Using existing ' + file);
    return;
  }
  if (!process.env.MIA_CONFIG_FILE && existsSync('.env') && existsSync(process.env.ROUTING_FILE || 'routes.json')) {
    console.log('Using existing .env and routing file. See handoff.config.example.json for single-file setup.');
    return;
  }
  const settings = JSON.parse(readFileSync(new URL('../handoff.config.example.json', import.meta.url), 'utf8'));
  settings.auth.adminToken = randomBytes(32).toString('hex');
  settings.auth.toolToken = randomBytes(32).toString('hex');
  if (staged) {
    settings.routing = JSON.parse(readFileSync(new URL('../routes.staged.example.json', import.meta.url), 'utf8'));
    settings.routing.recipients = {
      support_slack: { channel: 'slack' },
      support_whatsapp: { channel: 'whatsapp', contentSid: '' },
      support_phone: { channel: 'voice' },
    };
  }
  initialize(file, JSON.stringify(settings, null, 2) + '\n');
  console.log('Fill in ' + file + ', then run npm start.');
}

const [command, value] = process.argv.slice(2);
try {
  loadLegacyEnv();
  if (command === 'setup') {
    if (value && value !== '--staged') throw new Error('Usage: npm run ctl -- setup [--staged]');
    setup(value === '--staged');
  } else if (command === 'doctor') {
    const config = loadConfig();
    const response = await fetch(config.origin + '/health', { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!response.ok || (await response.json()).status !== 'ok') throw new Error('Public /health did not return the expected response.');
    console.log('Configured routing and reachable public HTTPS endpoint.');
  } else if (command === 'agent') {
    await request('/api/agent', 'POST', {});
  } else if (command === 'join' && value) {
    await request('/api/meetings', 'POST', { meetingLink: value });
  } else if (command === 'status' && value) {
    await request('/api/meetings/' + encodeURIComponent(value));
  } else if (command === 'timeline' && value) {
    await request('/api/meetings/' + encodeURIComponent(value), 'GET', undefined, printTimeline);
  } else if (command === 'stop' && value) {
    await request('/api/meetings/' + encodeURIComponent(value) + '/stop', 'POST', {});
  } else {
    throw new Error('Usage: npm run ctl -- setup [--staged]|doctor|agent|join <meeting-url>|status <meeting-id>|timeline <meeting-id>|stop <meeting-id>');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
