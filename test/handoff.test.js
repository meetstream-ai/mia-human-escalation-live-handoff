import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import twilio from 'twilio';
import { createApp } from '../src/app.js';

async function fixture(t, channel = 'sms', adjustments = {}, background = false, agentId = 'agent-1') {
  const dir = mkdtempSync(join(tmpdir(), 'mia-handoff-'));
  const database = join(dir, 'handoff.db');
  const origin = 'https://handoff.example';
  const config = {
    origin, database, adminToken: 'admin', toolToken: 'tool', meetstreamKey: 'meetstream', agentId,
    twilioSid: 'AC00000000000000000000000000000000', twilioToken: 'twilio',
    twilioFrom: '+15550001000', whatsappFrom: '+15550001002',
    slackToken: 'test-bot-token', slackSigningSecret: 'slack-secret', slackTeamId: 'T123',
    routes: { oncall: { channel, to: '+15550001001', webhook: 'https://hooks.slack.com/services/test',
      contentSid: 'HX00000000000000000000000000000000' },
      slack_replies: { channel: 'slack_api', conversation: 'C123', replyUser: 'U123' },
      phone_call: { channel: 'voice', to: '+15550001001' } },
    policy: {
      triggers: { explicit_human: 'oncall', authority_limit: 'oncall', time_limit: 'oncall', blocker_question: 'oncall' },
      liveLimitSeconds: 0, ackSeconds: 10, handoffSeconds: 15, fallback: 'resume',
      ...adjustments,
    },
  };
  let now = 100000;
  let deliveryFailure = false;
  let leaveCalls = 0;
  let createBots = 0;
  let botStatus = 'InMeeting';
  let rejectedAnswers = 0;
  let rejectSlack = false;
  const requests = [];
  const mockFetch = async (url, options) => {
    const pathname = new URL(url).pathname;
    requests.push({ pathname, options });
    if (pathname === '/api/v1/mia') return Response.json({ agent_config_id: 'agent-2' });
    if (pathname.endsWith('/create_bot')) return Response.json({ bot_id: 'bot-' + ++createBots });
    if (pathname.endsWith('/status')) return Response.json({ status: botStatus });
    if (pathname.endsWith('/remove_bot')) {
      return ++leaveCalls === 1 ? Response.json({ status: 'stop_requested' }, { status: 202 })
        : Response.json({ status: 'stopped' });
    }
    if (pathname.endsWith('/send_message')) {
      if (JSON.parse(options.body).message.startsWith('Responder') && rejectedAnswers > 0) {
        rejectedAnswers--;
        return new Response(null, { status: 429 });
      }
      return Response.json({ status: 'accepted' });
    }
    if (deliveryFailure) throw new Error('response lost after sending');
    if (pathname === '/services/test') return new Response('ok');
    if (pathname === '/api/chat.postMessage') {
      return rejectSlack ? Response.json({ ok: false, error: 'channel_not_found' })
        : Response.json({ ok: true, channel: 'C123', ts: '100.001' });
    }
    return Response.json({ sid: pathname.endsWith('Calls.json') ? 'CA-test' : 'SM-test' }, { status: 201 });
  };
  let app;
  let base;
  async function open() {
    app = createApp(config, { fetch: mockFetch, now: () => now, background });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = 'http://127.0.0.1:' + app.server.address().port;
  }
  await open();
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const get = (path) => fetch(base + path);
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const admin = { Authorization: 'Bearer admin' };
  const create = await post('/api/meetings', { meetingLink: 'https://meet.google.com/abc-defg-hij' }, admin);
  assert.equal(create.status, 201);
  const meeting = await create.json();
  const callback = new URL(JSON.parse(requests.find(r => r.pathname.endsWith('/create_bot')).options.body).callback_url);
  const lifecycle = (event) => post(callback.pathname, { event, bot_id: 'bot-1' });
  assert.equal((await lifecycle('bot.inmeeting')).status, 204);
  const inviteArgs = { incident_key: 'pricing', trigger: 'explicit_human', reason: 'Approval needed', brief: 'Confirm enterprise pricing.' };
  const tool = (name, args = {}, token = 'tool') => post('/tools/' + name, args, {
    Authorization: 'Bearer ' + token, 'X-Bot-ID': 'bot-1',
  });
  const invite = (args = {}) => tool('request_human', { ...inviteArgs, ...args });
  const detail = async () => (await fetch(base + '/api/meetings/' + meeting.id, { headers: admin })).json();
  const pages = () => requests.filter(r => /Messages.json|Calls.json|services\/test|chat\.postMessage/.test(r.pathname));
  const messages = () => requests.filter(r => r.pathname.endsWith('/send_message')).map(r => JSON.parse(r.options.body).message);
  const respond = (path, action, answer) => post(path, { action, answer });
  const voice = (url, params, signed = true) => fetch(base + new URL(url).pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': signed ? twilio.getExpectedTwilioSignature(config.twilioToken, url, params) : 'invalid' },
    body: new URLSearchParams(params),
  });
  const slack = (input, signed = true, timestamp = String(now / 1000)) => {
    const body = JSON.stringify(input);
    const signature = createHmac('sha256', config.slackSigningSecret).update('v0:' + timestamp + ':' + body).digest('hex');
    return fetch(base + '/hooks/slack/events', {
      method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'X-Slack-Request-Timestamp': timestamp,
        'X-Slack-Signature': signed ? 'v0=' + signature : 'invalid' },
    });
  };
  return {
    app: () => app, restart: async () => { await app.close(); await open(); },
    restartFromOldSchema: async () => {
      await app.close();
      const legacy = new DatabaseSync(database);
      legacy.exec('ALTER TABLE incident_deliveries DROP COLUMN binding');
      legacy.close();
      await open();
    },
    recoverInterruptedDispatch: async () => {
      await app.close();
      const db = new DatabaseSync(database);
      db.exec(`UPDATE outbox SET status = 'sending' WHERE kind = 'notify';
        UPDATE incidents SET delivery = 'sending';
        UPDATE incident_deliveries SET status = 'sending' WHERE status = 'queued';`);
      db.close();
      await open();
    },
    readTimeline: () => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'timeline', meeting.id], {
      cwd: dir, env: { PORT: new URL(base).port, ADMIN_TOKEN: 'admin' },
    }),
    advance: (seconds) => { now += seconds * 1000; }, failDelivery: () => { deliveryFailure = true; },
    setBotStatus: (status) => { botStatus = status; },
    configureRoute: (name, changes) => Object.assign(config.routes[name], changes),
    setAgentModel: model => { config.miaModel = model; },
    useWhatsAppSession: () => {
      config.routes.oncall.contentSid = undefined;
      config.routes.oncall.sessionOnly = true;
    },
    rateLimitNextAnswer: () => { rejectedAnswers = 1; },
    rejectSlack: () => { rejectSlack = true; },
    get, post, admin, tool, invite, detail, pages, messages, respond, voice, slack, lifecycle, requests,
    whatsapp: (params, signed = true) => voice(origin + '/hooks/twilio/messages', params, signed),
    responderPath: async () => '/r/' + (await detail()).incidents[0].code,
    work: () => app.work(), leaveCalls: () => leaveCalls,
  };
}

test('one SMS page survives concurrent retries and a restart, then acknowledgment and join yield MIA', async t => {
  const f = await fixture(t);
  const requests = await Promise.all([f.invite(), f.invite(), f.invite({ incident_key: 'different' })]);
  const results = await Promise.all(requests.map(r => r.json()));
  assert.deepEqual(results, Array(3).fill({ incident_key: 'pricing', state: 'pending' }));
  await f.work();
  await f.restart();
  await f.invite();
  await f.work();
  assert.equal(f.pages().length, 1);
  const page = f.pages()[0].options.body.get('Body');
  assert.match(page, /Approval needed/);
  assert.match(page, /Confirm enterprise pricing/);
  assert.match(page, /meet.google.com\/abc-defg-hij/);
  const path = await f.responderPath();
  assert.match(await (await f.get(path)).text(), /Acknowledge/);
  assert.equal((await f.respond(path, 'join')).status, 409);
  assert.equal((await f.respond(path, 'ack')).status, 200);
  assert.equal((await f.detail()).incidents[0].state, 'accepted');
  assert.equal((await f.tool('reply', { message: 'Queued while waiting?' })).status, 200);
  await f.work();
  assert.equal(f.leaveCalls(), 0);
  assert.equal((await f.respond(path, 'join')).status, 200);
  await f.tool('reply', { message: 'Queued after handoff?' });
  await f.work();
  assert.equal((await f.detail()).incidents[0].state, 'handed_off');
  assert.equal((await f.detail()).status, 'yielding');
  assert.equal(f.leaveCalls(), 1);
  f.advance(15);
  await f.work();
  assert.equal((await f.detail()).status, 'ended');
  assert.equal(f.messages().some(m => m.includes('Queued')), false);
  assert.equal(f.pages().length, 1);
});

test('Slack carries the responder link, and an unanswered incident resumes according to policy', async t => {
  const f = await fixture(t, 'slack');
  assert.equal((await f.tool('request_human', {}, 'wrong')).status, 401);
  await f.invite();
  await f.work();
  const payload = JSON.parse(f.pages()[0].options.body);
  assert.match(payload.text, /Approval needed/);
  assert.match(payload.text, /meet.google.com/);
  assert.match(payload.text, /handoff.example\/r\//);
  assert.ok(payload.blocks[1].text.text.includes('<https://handoff.example' + await f.responderPath() + '|Respond>'));
  assert.ok(payload.blocks[1].text.text.includes('<https://meet.google.com/abc-defg-hij|Open meeting>'));
  f.advance(10);
  assert.equal((await f.respond(await f.responderPath(), 'ack')).status, 409);
  await f.work();
  assert.equal((await f.detail()).incidents[0].state, 'timed_out');
  await f.tool('reply', { message: 'MIA resumed.' });
  await f.invite();
  await f.work();
  assert.match(f.messages().join('\n'), /No responder acknowledged/);
  assert.ok(f.messages().includes('MIA resumed.'));
  assert.equal(f.pages().length, 1);
});

test('elapsed limit routes one page and an acknowledged responder can time out before joining', async t => {
  const f = await fixture(t, 'sms', { liveLimitSeconds: 5, fallback: 'leave' });
  f.advance(5);
  await f.work();
  assert.equal((await f.detail()).incidents[0].trigger, 'time_limit');
  await f.respond(await f.responderPath(), 'ack');
  f.advance(15);
  await f.work();
  assert.equal((await f.detail()).incidents[0].state, 'timed_out');
  assert.equal(f.leaveCalls(), 1);
  assert.match(f.messages().join('\n'), /did not confirm/);
});

test('signed phone callbacks collect a spoken blocker answer and relay it once into the meeting', async t => {
  const f = await fixture(t, 'voice');
  await f.invite({ trigger: 'blocker_question', question: 'What rate can we offer?' });
  await f.work();
  const call = f.pages()[0].options.body;
  assert.equal(call.get('To'), '+15550001001');
  const twiml = call.get('Twiml');
  assert.match(twiml, /Press 1/);
  assert.doesNotMatch(twiml, /What rate can we offer|Confirm enterprise pricing/);
  const action = twiml.match(/action="([^"]+)"/)[1];
  const form = { CallSid: 'CA-test', SpeechResult: 'Finance approved five percent.' };
  assert.equal((await f.voice(action + '/answer', form, false)).status, 401);
  assert.match(await (await f.voice(action + '/answer', form)).text(), /unavailable/);
  assert.equal((await f.detail()).incidents[0].state, 'pending');
  const unlocked = await f.voice(action, { CallSid: 'CA-test', Digits: '1' });
  const questionPrompt = await unlocked.text();
  assert.match(questionPrompt, /What rate can we offer/);
  assert.match(questionPrompt, /input="speech"/);
  assert.equal((await f.detail()).incidents[0].state, 'accepted');
  const answerAction = questionPrompt.match(/action="([^"]+)"/)[1];
  assert.equal(answerAction, action + '/answer');
  assert.match(await (await f.voice(answerAction, form)).text(), /Thank you/);
  assert.equal((await f.voice(answerAction, form)).status, 200);
  await f.work();
  const incident = (await f.detail()).incidents[0];
  assert.equal(incident.state, 'handed_off');
  assert.equal(incident.resolution, 'answer');
  assert.equal(f.messages().filter(m => m.includes('Finance approved five percent.')).length, 1);
  assert.equal(f.leaveCalls(), 0);
});

test('voice join invitation announces a responder code and DTMF acknowledges without yielding', async t => {
  const f = await fixture(t, 'voice');
  await f.invite();
  await f.work();
  const twiml = f.pages()[0].options.body.get('Twiml');
  assert.match(twiml, /Press 1/);
  assert.doesNotMatch(twiml, /Approval needed|Confirm enterprise pricing/);
  const action = twiml.match(/action="([^"]+)"/)[1];
  const answered = await f.voice(action, { CallSid: 'CA-test', Digits: '1' });
  const brief = await answered.text();
  assert.match(brief, /Confirm enterprise pricing/);
  assert.match(brief, /handoff.example/);
  assert.equal((await f.detail()).incidents[0].state, 'accepted');
  assert.equal(f.leaveCalls(), 0);
});

test('trial voice checks the callback credential and CallSid and forwards the spoken answer', async t => {
  const f = await fixture(t, 'voice');
  f.configureRoute('oncall', { twimlWebhook: true });
  await f.invite({ trigger: 'blocker_question', question: 'When does the deployment window open?' });
  await f.work();
  const call = f.pages()[0].options.body;
  assert.deepEqual([...call.keys()], ['From', 'To', 'Url', 'StatusCallback']);
  const start = call.get('Url');
  const form = { CallSid: 'CA-test' };
  assert.equal((await f.voice(start.replace(/.$/, start.endsWith('0') ? '1' : '0'), form, false)).status, 401);
  assert.match(await (await f.voice(start, { CallSid: 'CA-other' })).text(), /unavailable/);
  const prompt = await (await f.voice(start, form, false)).text();
  assert.match(prompt, /<Say voice="Polly\.Joanna"><prosody rate="85%">Press 1/);
  assert.match(prompt, /Press 1/);
  assert.doesNotMatch(prompt, /deployment window/);
  const keypad = prompt.match(/action="([^"]+)"/)[1];
  const briefing = await (await f.voice(keypad, { ...form, Digits: '1' }, false)).text();
  assert.match(briefing, /<break time="550ms"\/>.*When does the deployment window open\?/);
  const answer = briefing.match(/action="([^"]+)"/)[1];
  assert.equal((await f.voice(answer.replace('/answer/', '/keypad/'), form, false)).status, 401);
  await f.voice(answer, { ...form, SpeechResult: 'It opens at 4:15.' }, false);
  await f.work();
  assert.match(f.messages().at(-1), /It opens at 4:15\./);
});

test('WhatsApp voice uses the Calls API and unlocks the briefing through the signed keypad callback', async t => {
  const f = await fixture(t, 'whatsapp_voice');
  await f.invite();
  await f.work();
  const call = f.pages()[0];
  assert.match(call.pathname, /Calls\.json$/);
  assert.equal(call.options.body.get('From'), 'whatsapp:+15550001002');
  assert.equal(call.options.body.get('To'), 'whatsapp:+15550001001');
  const action = call.options.body.get('Twiml').match(/action="([^"]+)"/)[1];
  const response = await f.voice(action, { CallSid: 'CA-test', Digits: '1' });
  assert.match(await response.text(), /Confirm enterprise pricing/);
  assert.equal((await f.detail()).incidents[0].state, 'accepted');
});

test('WhatsApp template invites a responder who can submit a text answer on the landing page', async t => {
  const f = await fixture(t, 'whatsapp');
  await f.invite({ trigger: 'blocker_question', question: 'Is the signing key ready?' });
  await f.work();
  const form = f.pages()[0].options.body;
  assert.equal(form.get('To'), 'whatsapp:+15550001001');
  assert.equal(form.has('Body'), false);
  assert.match(form.get('ContentSid'), /^HX/);
  const vars = JSON.parse(form.get('ContentVariables'));
  assert.match(vars[4], /Is the signing key ready/);
  const path = new URL(vars[3]).pathname;
  assert.equal((await f.respond(path, 'answer', 'Ready since noon.')).status, 200);
  await f.work();
  assert.match(f.messages().join('\n'), /Ready since noon/);
  assert.equal((await f.detail()).status, 'live');
});

test('a WhatsApp template can use provider defaults without sending four custom variables', async t => {
  const f = await fixture(t, 'whatsapp');
  f.configureRoute('oncall', { templateDefaults: true });
  await f.invite({ trigger: 'blocker_question', question: 'What is the deployment window?' });
  await f.work();
  const message = f.pages()[0].options.body;
  assert.ok(message.get('ContentSid'));
  assert.equal(message.has('Body'), false);
  assert.equal(message.has('ContentVariables'), false);
});

test('an ambiguous dispatch failure is never sent again', async t => {
  const f = await fixture(t);
  f.failDelivery();
  await f.invite();
  await f.work();
  await f.restart();
  await f.invite();
  await f.work();
  assert.equal(f.pages().length, 1);
  assert.equal((await f.detail()).incidents[0].delivery, 'unknown');
});

test('a queued page is discarded when the meeting ends before dispatch', async t => {
  const f = await fixture(t);
  await f.invite();
  await f.lifecycle('bot.stopped');
  await f.work();
  assert.equal(f.pages().length, 0);
  assert.equal((await f.detail()).incidents[0].state, 'timed_out');
});

test('polling recognizes post-call media processing when the stop webhook is missed', async t => {
  const f = await fixture(t, 'sms', { ackSeconds: 60 }, true);
  await f.invite();
  f.setBotStatus('MediaProcessing');
  await f.work();
  assert.equal((await f.detail()).status, 'ended');
  assert.equal((await f.detail()).incidents[0].resolution, 'meeting_ended');
  assert.equal(f.pages().length, 0);
});

test('hosted MIA configuration sends only authenticated tool calls and has no native output', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/agent', {}, f.admin)).status, 201);
  const payload = JSON.parse(f.requests.find(r => r.pathname.endsWith('/mia')).options.body);
  assert.equal(payload.agent.response_modality, 'action');
  assert.equal(payload.agent.tool_results_to_chat, false);
  assert.ok(payload.agent.custom_functions.every(tool => tool.payload_args_only &&
    tool.headers.Authorization === 'Bearer tool' && !tool.speak_after_execution));
});

test('join provisions hosted MIA once and reuses it across restart and concurrent joins', async t => {
  const f = await fixture(t, 'sms', {}, false, null);
  await f.restart();
  const joins = await Promise.all(['def-abcd-efg', 'ghi-jklm-nop'].map(code =>
    f.post('/api/meetings', { meetingLink: 'https://meet.google.com/' + code }, f.admin)));
  assert.deepEqual(joins.map(reply => reply.status), [201, 201]);
  assert.equal(f.requests.filter(r => r.pathname.endsWith('/mia')).length, 1);
  assert.deepEqual(f.requests.filter(r => r.pathname.endsWith('/create_bot')).map(r =>
    JSON.parse(r.options.body).agent_config_id), ['agent-2', 'agent-2', 'agent-2']);
  f.setAgentModel('new-model');
  await f.restart();
  assert.equal((await f.post('/api/meetings', { meetingLink: 'https://meet.google.com/pqr-stuv-wxy' }, f.admin)).status, 201);
  const agentRequests = f.requests.filter(r => r.pathname.endsWith('/mia'));
  assert.equal(agentRequests.length, 2);
  assert.equal(JSON.parse(agentRequests[1].options.body).model.model, 'new-model');
});

test('a retry of a request coalesced into an active incident keeps the original responder', async t => {
  const f = await fixture(t);
  const first = await (await f.invite()).json();
  const coalesced = { incident_key: 'pricing-approval' };
  assert.equal((await (await f.invite(coalesced)).json()).incident_key, first.incident_key);
  await f.work();
  f.advance(10);
  await f.work();
  assert.equal((await (await f.invite(coalesced)).json()).incident_key, first.incident_key);
  await f.work();
  assert.equal(f.pages().length, 1);
  await f.invite({ incident_key: 'unrelated-blocker', reason: 'Delivery deadline changed.' });
  await f.work();
  assert.equal(f.pages().length, 2);
});

test('the hosted agent sees incident state while the response capability stays in the page', async t => {
  const f = await fixture(t, 'slack');
  const result = await (await f.invite()).json();
  await f.work();
  const code = (await f.detail()).incidents[0].code;
  assert.ok(code);
  assert.match(JSON.parse(f.pages()[0].options.body).text, new RegExp(code));
  assert.deepEqual(result, { incident_key: 'pricing', state: 'pending' });
  assert.equal(JSON.stringify(result).includes(code), false);
});

test('responder receives HTTP 413 for a body over the request limit', async t => {
  const f = await fixture(t);
  const response = await f.tool('reply', { message: 'x'.repeat(17000) });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /too large/i);
});

test('an overdue link hides its briefing before the worker observes the deadline', async t => {
  const f = await fixture(t);
  await f.invite();
  const path = await f.responderPath();
  f.advance(10);
  const response = await f.get(path);
  const html = await response.text();
  assert.match(html, /Request closed/);
  assert.doesNotMatch(html, /Confirm enterprise pricing/);
});

test('a browser responder can open the voice controls and send a reviewed blocker answer', async t => {
  const f = await fixture(t, 'slack');
  await f.invite({ trigger: 'blocker_question', question: 'Is the rollout ready?' });
  const path = await f.responderPath();
  const page = await f.get(path);
  assert.match(page.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.match(await page.text(), /Start voice briefing/);
  const script = await f.get('/responder-voice.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('Content-Type'), /javascript/);
  assert.equal((await f.respond(path, 'answer', 'Rollout is ready.')).status, 200);
  await f.work();
  assert.equal(f.messages().filter(msg => msg.endsWith('Rollout is ready.')).length, 1);
  assert.match(await (await f.get(path)).text(), /Answer received/);
});

const blocker = { trigger: 'blocker_question', question: 'Has Finance approved the rate?' };
const slackReply = (overrides = {}) => ({
  type: 'event_callback', team_id: 'T123',
  event: { type: 'message', channel: 'C123', thread_ts: '100.001', user: 'U123',
    text: 'Finance approved the rate.', ...overrides },
});
const whatsappReply = (overrides = {}) => ({
  From: 'whatsapp:+15550001001', To: 'whatsapp:+15550001002',
  OriginalRepliedMessageSid: 'SM-test', Body: 'The rate is approved.', ...overrides,
});

test('Slack verifies event setup and only the designated author can respond in the original thread', async t => {
  const f = await fixture(t, 'sms', { triggers: { blocker_question: 'slack_replies' } });
  assert.deepEqual(await (await f.slack({ type: 'url_verification', challenge: 'challenge' })).json(), { challenge: 'challenge' });
  await f.invite(blocker);
  await f.work();
  assert.equal(f.pages()[0].pathname, '/api/chat.postMessage');
  assert.equal((await f.slack(slackReply(), false)).status, 401);
  assert.equal((await f.slack(slackReply(), true, '0')).status, 200);
  f.advance(301);
  assert.equal((await f.slack(slackReply(), true, '0')).status, 401);
});

test('wrong Slack and WhatsApp destinations cannot resolve a blocker, then the first authorized text wins', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: ['slack_replies', 'oncall'] } });
  await Promise.all([f.invite(blocker), f.invite(blocker)]);
  await f.work();
  assert.deepEqual(f.pages().map(x => x.pathname.split('/').at(-1)), ['chat.postMessage', 'Messages.json']);
  await f.restart();
  await f.invite(blocker);
  await f.work();
  assert.equal(f.pages().length, 2);
  assert.equal((await f.slack(slackReply({ user: 'U999' }))).status, 200);
  assert.equal((await f.slack(slackReply({ thread_ts: '999.999' }))).status, 200);
  assert.equal((await f.slack(slackReply(), false)).status, 401);
  assert.equal((await f.whatsapp(whatsappReply(), false)).status, 401);
  assert.equal((await f.whatsapp(whatsappReply({ From: 'whatsapp:+15550001003' }))).status, 200);
  assert.equal((await f.whatsapp(whatsappReply({ OriginalRepliedMessageSid: 'SM-other' }))).status, 200);
  assert.equal((await f.detail()).incidents[0].state, 'pending');
  assert.equal((await f.whatsapp(whatsappReply())).status, 200);
  assert.equal((await f.slack(slackReply())).status, 200);
  assert.equal((await f.whatsapp(whatsappReply())).status, 200);
  await f.work();
  const incident = (await f.detail()).incidents[0];
  assert.equal(incident.answer, 'The rate is approved.');
  assert.equal(incident.state, 'handed_off');
  assert.equal(incident.deliveries.length, 2);
  assert.deepEqual(f.messages().filter(m => m.startsWith('Responder')), [
    'Responder’s answer to “Has Finance approved the rate?”\nThe rate is approved.',
  ]);
  assert.equal((await f.detail()).status, 'live');
});

test('a Slack thread reply forwards the answer to the originating meeting', async t => {
  const f = await fixture(t, 'sms', { triggers: { blocker_question: 'slack_replies' } });
  await f.invite(blocker);
  await f.work();
  assert.equal((await f.slack(slackReply())).status, 200);
  await f.work();
  assert.match(f.messages().at(-1), /Finance approved the rate/);
  assert.equal((await f.detail()).incidents[0].answer, 'Finance approved the rate.');
});

test('an explicit WhatsApp session route sends free text and accepts a quoted reply', async t => {
  const f = await fixture(t, 'whatsapp');
  f.useWhatsAppSession();
  await f.invite(blocker);
  await f.work();
  const form = f.pages()[0].options.body;
  assert.equal(form.has('ContentSid'), false);
  assert.match(form.get('Body'), /Has Finance approved the rate\?/);
  await f.whatsapp(whatsappReply());
  await f.work();
  assert.match(f.messages().at(-1), /The rate is approved/);
});

test('an explicitly rate-limited answer is retried without sending a second notification', async t => {
  const f = await fixture(t, 'sms', { triggers: { blocker_question: 'slack_replies' } });
  await f.invite(blocker);
  await f.work();
  f.rateLimitNextAnswer();
  await f.slack(slackReply());
  await f.work();
  assert.deepEqual((await f.detail()).effects.at(-1), { kind: 'chat', status: 'queued' });
  f.advance(5);
  await f.work();
  assert.deepEqual((await f.detail()).effects.at(-1), { kind: 'chat', status: 'sent' });
  assert.equal(f.pages().length, 1);
});

test('Slack blocker briefings use the authorized thread without publishing the responder credential', async t => {
  const f = await fixture(t, 'slack_api', { triggers: { blocker_question: 'slack_replies' } });
  await f.invite(blocker);
  await f.work();
  const notification = f.pages()[0].options.body;
  const code = (await f.detail()).incidents[0].code;
  assert.equal(notification.includes(code), false);
  assert.match(notification, /Reply in this thread/);
  assert.equal((await f.get('/r/' + code)).status, 404);
  await f.slack(slackReply());
  await f.work();
  assert.equal((await f.detail()).incidents[0].answer, 'Finance approved the rate.');
});

test('a queued briefing is withheld when its recipient changes before a restart', async t => {
  const f = await fixture(t, 'whatsapp');
  await f.invite(blocker);
  f.configureRoute('oncall', { to: '+15550001003' });
  await f.restart();
  await f.work();
  assert.equal(f.pages().length, 0);
  assert.equal((await f.detail()).incidents[0].deliveries[0].status, 'failed');
});

test('a queued phone call is withheld if its callback mode changes before dispatch', async t => {
  const f = await fixture(t, 'voice');
  await f.invite(blocker);
  f.configureRoute('oncall', { twimlWebhook: true });
  await f.restart();
  await f.work();
  assert.equal(f.pages().length, 0);
  assert.equal((await f.detail()).incidents[0].deliveries[0].status, 'failed');
});

test('reassigning a Slack route does not transfer the authority to answer an existing incident', async t => {
  const f = await fixture(t, 'slack_api', { triggers: { blocker_question: 'slack_replies' } });
  await f.invite(blocker);
  await f.work();
  f.configureRoute('slack_replies', { replyUser: 'U999' });
  await f.restart();
  await f.slack(slackReply({ user: 'U999' }));
  assert.equal((await f.detail()).incidents[0].state, 'pending');
  await f.slack(slackReply());
  await f.work();
  assert.equal((await f.detail()).incidents[0].answer, 'Finance approved the rate.');
});

test('upgrading a pending cross-channel incident closes a previously shared Slack answer link', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: ['slack_replies', 'oncall'] } });
  await f.invite(blocker);
  await f.work();
  const path = await f.responderPath();
  assert.equal((await f.get(path)).status, 200);
  await f.restartFromOldSchema();
  assert.equal((await f.get(path)).status, 404);
  await f.whatsapp(whatsappReply());
  await f.work();
  assert.equal((await f.detail()).incidents[0].answer, 'The rate is approved.');
  assert.equal(f.pages().length, 2);
});

const stagedRoute = {
  stages: [
    { route: 'slack_replies', waitSeconds: 10 },
    { route: 'oncall', waitSeconds: 15 },
    { route: 'phone_call', waitSeconds: 25 },
  ],
};
const channelOrder = f => f.pages().map(x => x.pathname.split('/').at(-1));
const timelineKinds = item => item.timeline.map(event => event.kind);

test('staged escalation gives Slack, WhatsApp, and the call separate windows across a restart', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: stagedRoute } });
  await f.invite(blocker);
  await f.work();
  assert.deepEqual(channelOrder(f), ['chat.postMessage']);
  f.advance(9);
  await f.work();
  assert.equal(f.pages().length, 1);
  f.advance(40);
  await f.restart();
  await f.work();
  assert.deepEqual(channelOrder(f), ['chat.postMessage', 'Messages.json']);
  f.advance(14);
  await f.work();
  assert.equal(f.pages().length, 2);
  f.advance(1);
  await f.work();
  assert.deepEqual(channelOrder(f), ['chat.postMessage', 'Messages.json', 'Calls.json']);
  const call = f.pages().at(-1).options.body;
  assert.deepEqual(call.getAll('StatusCallbackEvent'), ['initiated', 'ringing', 'answered', 'completed']);
  assert.equal((await f.voice(call.get('StatusCallback'), { CallSid: 'CA-test', CallStatus: 'in-progress' })).status, 204);
  f.advance(24);
  await f.work();
  assert.equal((await f.detail()).incidents[0].state, 'pending');
  f.advance(1);
  await f.work();
  const incident = (await f.detail()).incidents[0];
  assert.equal(incident.state, 'timed_out');
  assert.deepEqual(incident.timeline.filter(e => e.kind === 'provider_accepted').map(e => e.route),
    ['slack_replies', 'oncall', 'phone_call']);
  assert.ok(incident.timeline.some(e => e.kind === 'provider_delivery_status' && e.detail === 'in-progress'));
  assert.ok(timelineKinds(incident).includes('incident_timed_out'));
  assert.match(f.messages().at(-1), /MIA is available again/);
});

test('a Slack blocker answer cancels the remaining channels and records meeting chat acceptance', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: stagedRoute } });
  await f.invite(blocker);
  await f.work();
  await f.slack(slackReply());
  await f.restart();
  f.advance(60);
  await f.invite(blocker);
  await f.work();
  const [incident] = (await f.detail()).incidents;
  assert.deepEqual(channelOrder(f), ['chat.postMessage']);
  assert.deepEqual(incident.deliveries.map(x => x.status), ['sent', 'cancelled', 'cancelled']);
  assert.ok(timelineKinds(incident).includes('answer_received'));
  assert.equal(incident.timeline.find(e => e.kind === 'answer_received').source, 'slack');
  assert.ok(timelineKinds(incident).includes('meeting_chat_accepted'));
  assert.match(f.messages().at(-1), /Finance approved the rate/);
});

test('a WhatsApp reply before the call suppresses the call and late Slack replies cannot overwrite it', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: stagedRoute } });
  await f.invite(blocker);
  await f.work();
  f.advance(10);
  await f.work();
  await f.whatsapp(whatsappReply());
  await f.slack(slackReply());
  f.advance(40);
  await f.work();
  const [incident] = (await f.detail()).incidents;
  assert.deepEqual(channelOrder(f), ['chat.postMessage', 'Messages.json']);
  assert.equal(incident.answer, 'The rate is approved.');
  assert.equal(incident.timeline.filter(e => e.kind === 'answer_received').length, 1);
  assert.equal(incident.timeline.find(e => e.kind === 'answer_received').source, 'whatsapp');
});

test('a native Slack response acknowledges a staged join request and prevents a call', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { explicit_human: stagedRoute } });
  await f.invite();
  await f.work();
  await f.slack(slackReply({ text: 'I will join now.' }));
  const [incident] = (await f.detail()).incidents;
  assert.equal(incident.state, 'accepted');
  assert.ok(timelineKinds(incident).includes('responder_acknowledged'));
  await f.respond(await f.responderPath(), 'join');
  f.advance(60);
  await f.work();
  assert.deepEqual(channelOrder(f), ['chat.postMessage']);
  assert.ok(timelineKinds((await f.detail()).incidents[0]).includes('join_confirmed'));
});

test('a definite rejection advances immediately and signed WhatsApp receipts appear once on the timeline', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: stagedRoute } });
  f.rejectSlack();
  await f.invite(blocker);
  await f.work();
  assert.deepEqual(channelOrder(f), ['chat.postMessage', 'Messages.json']);
  const notification = f.pages()[1].options.body;
  const receiptUrl = notification.get('StatusCallback');
  assert.ok(receiptUrl);
  const payload = { MessageSid: 'SM-test', MessageStatus: 'delivered' };
  assert.equal((await f.voice(receiptUrl, payload, false)).status, 401);
  assert.equal((await f.voice(receiptUrl, { ...payload, MessageSid: 'SM-other' })).status, 204);
  await f.voice(receiptUrl, payload);
  await f.voice(receiptUrl, payload);
  const [incident] = (await f.detail()).incidents;
  assert.equal(incident.timeline.filter(e => e.kind === 'provider_delivery_status').length, 1);
  assert.equal(incident.timeline.find(e => e.kind === 'provider_delivery_status').detail, 'delivered');
  assert.ok(timelineKinds(incident).includes('provider_failed'));
});

test('an interrupted send never re-sends Slack and gives it a window before the next provider', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: stagedRoute } });
  await f.invite(blocker);
  await f.recoverInterruptedDispatch();
  await f.work();
  assert.deepEqual(channelOrder(f), []);
  f.advance(9);
  await f.work();
  assert.deepEqual(channelOrder(f), []);
  f.advance(1);
  await f.work();
  const [incident] = (await f.detail()).incidents;
  assert.deepEqual(channelOrder(f), ['Messages.json']);
  assert.ok(timelineKinds(incident).includes('provider_unconfirmed'));
});

test('the operator CLI reads a human-readable timeline for a resolved incident', async t => {
  const f = await fixture(t, 'whatsapp', { triggers: { blocker_question: stagedRoute } });
  await f.invite(blocker);
  await f.work();
  await f.slack(slackReply());
  await f.work();
  const { stdout } = await f.readTimeline();
  assert.match(stdout, /pricing/);
  assert.match(stdout, /Provider accepted.*slack_replies/);
  assert.match(stdout, /Answer received.*slack/);
  assert.match(stdout, /Stage cancelled.*phone_call/);
  assert.match(stdout, /Meeting chat accepted.*responder answer/);
  assert.doesNotMatch(stdout, /Finance approved the rate/);
  t.diagnostic(stdout.trimEnd());
});
