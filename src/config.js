import { existsSync, readFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { resolve } from 'node:path';

const triggers = ['explicit_human', 'authority_limit', 'time_limit', 'blocker_question'];
const phone = /^\+[1-9]\d{6,14}$/;
export const defaultConfigFile = 'handoff.config.json';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function requireValue(env, name, pattern, file = '.env', field = name) {
  const value = typeof env[name] === 'string' ? env[name].trim() : '';
  check(value && (!pattern || pattern.test(value)), 'Set a valid ' + field + ' in ' + file + '.');
  return value;
}

export function loadLegacyEnv() {
  if (!process.env.MIA_CONFIG_FILE && !existsSync(defaultConfigFile) && existsSync('.env')) {
    process.loadEnvFile('.env');
  }
}

export function readSettings(env = process.env) {
  const file = env.MIA_CONFIG_FILE || defaultConfigFile;
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && !env.MIA_CONFIG_FILE) return null;
    throw new Error('Could not read ' + file + '.');
  }
  let settings;
  try { settings = JSON.parse(raw); } catch { throw new Error(file + ' must contain valid JSON.'); }
  check(settings && typeof settings === 'object' && !Array.isArray(settings), file + ' must contain a JSON object.');
  return { file, settings };
}

const settingPaths = {
  PUBLIC_BASE_URL: 'publicBaseUrl', DATABASE_PATH: 'databasePath',
  ADMIN_TOKEN: 'auth.adminToken', MIA_TOOL_TOKEN: 'auth.toolToken', MEETSTREAM_API_KEY: 'meetstream.apiKey',
  MEETSTREAM_AGENT_ID: 'meetstream.agentId', MIA_KEY_SOURCE: 'meetstream.keySource',
  MIA_MODEL: 'meetstream.model', MIA_LANGUAGE: 'meetstream.language',
  SLACK_WEBHOOK_URL: 'slack.webhookUrl', SLACK_BOT_TOKEN: 'slack.botToken',
  SLACK_SIGNING_SECRET: 'slack.signingSecret', SLACK_TEAM_ID: 'slack.teamId',
  TWILIO_ACCOUNT_SID: 'twilio.accountSid', TWILIO_AUTH_TOKEN: 'twilio.authToken',
  TWILIO_FROM: 'twilio.voiceFrom', TWILIO_WHATSAPP_FROM: 'twilio.whatsappFrom',
};

export function operatorSettings(env, unified = readSettings(env)) {
  const settings = unified?.settings;
  const port = Number((settings ? settings.port : env.PORT) ?? 8080);
  const bindHost = (settings ? settings.bindHost : env.BIND_HOST) || '127.0.0.1';
  const token = settings ? settings.auth?.adminToken : env.ADMIN_TOKEN;
  check(Number.isInteger(port) && port > 0 && port < 65536, 'Set a port between 1 and 65535.');
  check(typeof bindHost === 'string' && (isIPv6(bindHost) || /^[\w.-]+$/.test(bindHost)), 'Set a valid bind host.');
  return { port, bindHost, adminToken: typeof token === 'string' ? token.trim() : '' };
}

export function loadConfig(env = process.env) {
  const unified = readSettings(env);
  const { port, bindHost } = operatorSettings(env, unified);
  if (unified) {
    env = Object.fromEntries(Object.entries(settingPaths).map(([key, path]) =>
      [key, path.split('.').reduce((value, field) => value?.[field], unified.settings)]));
  }
  const need = (key, pattern) => requireValue(env, key, pattern, unified?.file, unified ? settingPaths[key] : key);
  const publicBaseUrl = need('PUBLIC_BASE_URL');
  let url;
  try { url = new URL(publicBaseUrl); } catch { throw new Error('Set a valid public HTTPS origin.'); }
  check(url.protocol === 'https:' && url.href === url.origin + '/', 'PUBLIC_BASE_URL must be an HTTPS origin with no path.');
  const adminToken = need('ADMIN_TOKEN', /^[a-zA-Z0-9_-]{32,}$/);
  const toolToken = need('MIA_TOOL_TOKEN', /^[a-zA-Z0-9_-]{32,}$/);
  check(adminToken !== toolToken, 'Use distinct ADMIN_TOKEN and MIA_TOOL_TOKEN values.');
  const meetstreamKey = need('MEETSTREAM_API_KEY');
  const miaKeySource = env.MIA_KEY_SOURCE ?? 'meetstream';
  check(['meetstream', 'user'].includes(miaKeySource), 'MIA_KEY_SOURCE must be meetstream or user.');

  const policyFile = unified?.file ?? (env.ROUTING_FILE || 'routes.json');
  const policy = unified ? unified.settings.routing : JSON.parse(readFileSync(policyFile, 'utf8'));
  check(policy && typeof policy.triggers === 'object' && policy.triggers && !Array.isArray(policy.triggers) &&
    Object.keys(policy.triggers).length, 'Configure at least one trigger in ' + policyFile + '.');
  check(policy.recipients && typeof policy.recipients === 'object' && !Array.isArray(policy.recipients),
    'Configure recipients in ' + policyFile + '.');
  for (const field of ['ackSeconds', 'handoffSeconds', 'liveLimitSeconds']) {
    const min = field === 'liveLimitSeconds' ? 0 : 5;
    check(Number.isInteger(policy[field]) && policy[field] >= min && policy[field] <= 86400,
      field + ' must be an integer between ' + min + ' and 86400.');
  }
  check(Object.hasOwn(policy.triggers, 'time_limit') === (policy.liveLimitSeconds > 0),
    'Configure time_limit and liveLimitSeconds together, or remove time_limit and set liveLimitSeconds to 0.');
  check(['resume', 'leave'].includes(policy.fallback), 'Fallback must be resume or leave.');

  const routes = Object.create(null);
  for (const [trigger, configured] of Object.entries(policy.triggers)) {
    check(triggers.includes(trigger), 'Unknown trigger ' + trigger + '.');
    const staged = configured && typeof configured === 'object' && !Array.isArray(configured);
    const stages = staged ? configured.stages : null;
    if (staged) {
      check(Array.isArray(stages) && stages.length === 3 && stages.every(stage =>
        stage && typeof stage.route === 'string' && Number.isInteger(stage.waitSeconds) &&
        stage.waitSeconds >= 5 && stage.waitSeconds <= 86400),
      'Configure three stages with route and waitSeconds (5–86400) for ' + trigger + '.');
    }
    const names = staged ? stages.map(stage => stage.route) : [configured].flat();
    check(names.length > 0 && names.length <= 4 && new Set(names).size === names.length,
      'Provide one to four distinct recipients for ' + trigger + '.');
    for (const name of names) {
      check(typeof name === 'string' && Object.hasOwn(policy.recipients, name), 'Missing recipient for ' + trigger + '.');
      routes[name] ??= loadRoute(name, policy.recipients[name], need, unified);
    }
    const channels = names.map(name => ({
      slack_api: 'slack', whatsapp_voice: 'voice',
    })[routes[name].channel] ?? routes[name].channel);
    check(new Set(channels).size === channels.length, 'Configure at most one recipient per channel for ' + trigger + '.');
    if (staged) {
      check(channels.join(',') === 'slack,whatsapp,voice',
        'Stages must be ordered Slack, WhatsApp message, and voice call for ' + trigger + '.');
    }
  }

  const channels = new Set(Object.values(routes).map(route => route.channel));
  const usesTwilio = [...channels].some(channel => channel !== 'slack' && channel !== 'slack_api');
  const usesSlackEvents = channels.has('slack_api');
  return {
    port, bindHost, origin: url.origin, adminToken, toolToken,
    meetstreamKey, policy, routes, miaKeySource,
    database: resolve(env.DATABASE_PATH || '.data/handoff.sqlite'), agentId: env.MEETSTREAM_AGENT_ID?.trim() || undefined,
    miaModel: env.MIA_MODEL, miaLanguage: env.MIA_LANGUAGE,
    slackToken: usesSlackEvents ? need('SLACK_BOT_TOKEN', /^xoxb-.+$/) : undefined,
    slackSigningSecret: usesSlackEvents ? need('SLACK_SIGNING_SECRET') : undefined,
    slackTeamId: usesSlackEvents ? need('SLACK_TEAM_ID', /^T[A-Z0-9]+$/) : undefined,
    twilioSid: usesTwilio ? need('TWILIO_ACCOUNT_SID', /^AC[a-f\d]{32}$/i) : undefined,
    twilioToken: usesTwilio ? need('TWILIO_AUTH_TOKEN') : undefined,
    twilioFrom: channels.has('sms') || channels.has('voice') ? need('TWILIO_FROM', phone) : undefined,
    whatsappFrom: channels.has('whatsapp') || channels.has('whatsapp_voice') ?
      need('TWILIO_WHATSAPP_FROM', phone) : undefined,
  };
}

function loadRoute(name, route, need, unified) {
  check(route && ['slack', 'slack_api', 'sms', 'voice', 'whatsapp', 'whatsapp_voice'].includes(route.channel),
    'Unknown recipient channel for ' + name + '.');
  if (route.channel === 'slack') {
    check(unified || typeof route.webhookEnv === 'string', 'Set webhookEnv for recipient ' + name + '.');
    const pattern = /^https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_/-]+$/;
    const webhook = unified && route.webhookUrl !== undefined
      ? requireValue({ webhookUrl: route.webhookUrl }, 'webhookUrl', pattern, unified.file + ' recipient ' + name)
      : need(unified ? 'SLACK_WEBHOOK_URL' : route.webhookEnv, pattern);
    return { channel: route.channel, webhook };
  }
  if (route.channel === 'slack_api') {
    check(/^[CDG][A-Z0-9]+$/.test(route.conversation ?? ''), 'Set the Slack conversation ID for ' + name + '.');
    check(/^[UW][A-Z0-9]+$/.test(route.replyUser ?? ''), 'Set the Slack responder user ID for ' + name + '.');
    return { channel: route.channel, conversation: route.conversation, replyUser: route.replyUser };
  }
  const to = route.to ?? unified?.settings.twilio?.responderNumber;
  check(typeof to === 'string' && phone.test(to), 'Use an E.164 recipient number for ' + name + '.');
  if (route.channel === 'whatsapp') {
    const sessionOnly = route.sessionOnly === true;
    check(sessionOnly ? !route.contentSid : /^HX[a-f\d]{32}$/i.test(route.contentSid ?? ''),
      'Configure either an approved WhatsApp Content SID or sessionOnly for ' + name + '.');
    const templateDefaults = route.templateDefaults === true;
    check(!(sessionOnly && templateDefaults), 'Use templateDefaults with a WhatsApp Content SID for ' + name + '.');
    return { channel: route.channel, to, contentSid: route.contentSid, sessionOnly, templateDefaults };
  }
  if (route.channel === 'voice' && route.twimlWebhook === true) {
    return { channel: route.channel, to, twimlWebhook: true };
  }
  return { channel: route.channel, to };
}
