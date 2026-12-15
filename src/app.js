import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createProviders, escapeMarkup, ProviderError, responseXml, trialVoicePath, voiceBriefing, voiceGreeting } from './providers.js';
import { coordinator, HttpError, shortText } from './handoff.js';
import { codePage, page, responderPage } from './responder.js';
import { openStore } from './store.js';

const voiceScript = readFileSync(new URL('./responder-voice.js', import.meta.url));

function matches(actual, expected) {
  return typeof actual === 'string' && Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

async function readRawBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(raw) {
  try {
    const result = raw ? JSON.parse(raw) : {};
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch {
    // Use the same error for malformed JSON and non-object JSON.
  }
  throw new HttpError(400, 'Expected a JSON object.');
}

async function readBody(req) {
  const raw = (await readRawBody(req)).toString();
  if (req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return parseJson(raw);
}

function verifySlack(req, rawBody, secret, now) {
  const timestamp = req.headers['x-slack-request-timestamp'];
  if (!secret || typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const signature = createHmac('sha256', secret).update('v0:' + timestamp + ':').update(rawBody).digest('hex');
  return matches(req.headers['x-slack-signature'], 'v0=' + signature);
}

export function createApp(config, { fetch = globalThis.fetch, now = Date.now, background = true } = {}) {
  const store = openStore(config.database);
  const providers = createProviders(config, fetch);
  const service = coordinator(store, providers, config, now);
  let running;
  function work() {
    if (!running) running = (async () => {
      if (background) await service.poll();
      service.checkDue();
      await service.dispatch();
    })().finally(() => { running = undefined; });
    return running;
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const parts = path.split('/').slice(1);
    const form = req.headers['content-type']?.startsWith('application/x-www-form-urlencoded');
    const post = req.method === 'POST';
    const get = req.method === 'GET';
    const send = (status, content, type) => {
      res.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
      });
      res.end(content);
    };
    const json = (status, body) => send(status, JSON.stringify(body), 'application/json');
    const html = (status, body) => send(status, body, 'text/html; charset=utf-8');
    const xml = body => send(200, body, 'application/xml; charset=utf-8');
    const authorize = token => {
      if (!matches(req.headers.authorization, 'Bearer ' + token)) throw new HttpError(401, 'Unauthorized.');
    };

    try {
      if (get && path === '/health') return json(200, { status: 'ok' });
      if (get && path === '/responder-voice.js') return send(200, voiceScript, 'text/javascript; charset=utf-8');
      if (get && (path === '/' || path === '/r')) return html(200, codePage());
      if (post && (path === '/' || path === '/r')) {
        const code = String((await readBody(req)).code ?? '').toLowerCase().replace(/[\s-]/g, '');
        if (!/^[a-f0-9]{16}$/.test(code) || !service.responderIncident(code)) throw new HttpError(404, 'Responder code not found.');
        res.writeHead(303, { Location: '/r/' + code, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        return res.end();
      }
      if (parts[0] === 'r' && parts.length === 2 && (get || post)) {
        const code = parts[1];
        let item = service.responderIncident(code);
        if (!item) throw new HttpError(404, 'Responder link not found.');
        if (post) {
          const body = await readBody(req);
          if (!['ack', 'join', 'answer'].includes(body.action)) throw new HttpError(400, 'Unknown response action.');
          const answer = body.action === 'answer' ? shortText(body.answer, 'answer', 600) : null;
          item = service.respond(code, body.action, answer);
          if (!form) return json(200, { state: item.state, resolution: item.resolution });
        }
        return html(200, responderPage(item, service.meeting(item.meeting_id)));
      }

      const trialVoice = parts.length === 7 && parts[4] === 'trial' && ['start', 'keypad', 'answer'].includes(parts[5]);
      const voiceAnswer = (trialVoice && parts[5] === 'answer') || (parts.length === 5 && parts[4] === 'answer');
      if (post && parts[0] === 'hooks' && parts[1] === 'twilio' && parts[2] === 'voice' &&
          (parts.length === 4 || voiceAnswer || trialVoice)) {
        const input = await readBody(req);
        const verified = form && (trialVoice ? matches(path, trialVoicePath(config, parts[3], parts[5]))
          : providers.verifyTwilio(path, req.headers['x-twilio-signature'], input));
        if (!verified) throw new HttpError(401, 'Invalid Twilio callback credentials.');
        const item = input.CallSid && service.voiceIncident(parts[3], input.CallSid, trialVoice);
        if (!item || (input.AccountSid && input.AccountSid !== config.twilioSid)) {
          return xml(responseXml('This request is unavailable.'));
        }
        try {
          if (trialVoice && parts[5] === 'start') {
            return xml(item.state === 'pending' && service.meeting(item.meeting_id).status === 'live' ?
              voiceGreeting(config.origin, item.code, config.origin + trialVoicePath(config, item.code, 'keypad')) :
              responseXml('This request is unavailable.'));
          }
          if (voiceAnswer) {
            if (item.mode !== 'answer' || (item.state !== 'accepted' && item.resolution !== 'answer')) {
              return xml(responseXml('This request is unavailable.'));
            }
            if (!input.SpeechResult?.trim()) return xml(responseXml('No answer was received. Goodbye.'));
            service.respond(item.code, 'answer', shortText(input.SpeechResult, 'answer', 600), 'phone');
            return xml(responseXml('Thank you. Your answer will be shared in the live meeting.'));
          }
          if (input.Digits === '1') {
            service.respond(item.code, 'ack', null, 'phone');
            const answerUrl = trialVoice ? config.origin + trialVoicePath(config, item.code, 'answer') : undefined;
            return xml(voiceBriefing(config.origin, item, answerUrl));
          }
          return xml(responseXml('No valid response was received. Goodbye.'));
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          return xml(responseXml(error.status === 409 ? 'This request has closed.' : 'The answer could not be saved.'));
        }
      }

      if (post && parts[0] === 'hooks' && parts[1] === 'twilio' && parts[2] === 'status' && parts.length === 5) {
        const input = await readBody(req);
        if (!form || !providers.verifyTwilio(path, req.headers['x-twilio-signature'], input)) {
          throw new HttpError(401, 'Invalid Twilio signature.');
        }
        if (!input.AccountSid || input.AccountSid === config.twilioSid) {
          service.captureDeliveryStatus(parts[3], decodeURIComponent(parts[4]), input);
        }
        return send(204, undefined, 'application/json');
      }

      if (post && path === '/hooks/twilio/messages') {
        const input = await readBody(req);
        if (!form || !providers.verifyTwilio(path, req.headers['x-twilio-signature'], input)) {
          throw new HttpError(401, 'Invalid Twilio signature.');
        }
        if (config.whatsappFrom && input.To === 'whatsapp:' + config.whatsappFrom &&
            (!input.AccountSid || input.AccountSid === config.twilioSid)) {
          service.captureTextReply('whatsapp', input.OriginalRepliedMessageSid, input.From, input.Body);
        }
        return xml('<Response/>');
      }

      if (post && path === '/hooks/slack/events') {
        const raw = await readRawBody(req);
        if (!verifySlack(req, raw, config.slackSigningSecret, now())) throw new HttpError(401, 'Invalid Slack signature.');
        const input = parseJson(raw.toString());
        if (input.type === 'url_verification' && typeof input.challenge === 'string') {
          return json(200, { challenge: input.challenge });
        }
        const event = input.event;
        if (input.type === 'event_callback' && input.team_id === config.slackTeamId && event?.type === 'message' &&
            !event.subtype && !event.bot_id && typeof event.channel === 'string' && typeof event.thread_ts === 'string') {
          service.captureTextReply('slack_api', event.channel + ':' + event.thread_ts, event.user, event.text);
        }
        return json(200, {});
      }

      if (post && parts[0] === 'hooks' && parts[1] === 'meetstream' && parts.length === 4) {
        const row = service.meeting(parts[2]);
        if (!row || !matches(parts[3], row.callback_token)) throw new HttpError(401, 'Unauthorized.');
        service.lifecycle(row, await readBody(req));
        return send(204, undefined, 'application/json');
      }

      if (post && parts[0] === 'tools' && parts.length === 2) {
        authorize(config.toolToken);
        const bot = req.headers['x-bot-id'];
        const row = typeof bot === 'string' && service.byBot(bot);
        if (!row) throw new HttpError(404, 'Bot is not registered for handoff.');
        const input = await readBody(req);
        if (parts[1] === 'reply') return json(200, { queued: service.reply(row.id, input) });
        if (parts[1] === 'request_human') {
          const item = service.requestHuman(row.id, input);
          return json(200, item ? { incident_key: item.incident_key, state: item.state } : { state: 'inactive' });
        }
      }

      if (parts[0] === 'api') {
        authorize(config.adminToken);
        if (post && path === '/api/agent') {
          await readBody(req);
          return json(201, { agentId: await service.provisionAgent(true) });
        }
        if (post && path === '/api/meetings') return json(201, await service.create(await readBody(req)));
        if (get && parts[1] === 'meetings' && parts.length === 3) return json(200, service.inspect(parts[2]));
        if (post && parts[1] === 'meetings' && parts.length === 4 && parts[3] === 'stop') return json(202, service.stop(parts[2]));
      }
      throw new HttpError(404, 'Route not found.');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 502;
      const message = error instanceof HttpError ? error.message : 'Request could not be completed. ' +
        (error instanceof ProviderError ? error.message : 'Check the service log.');
      if (!(error instanceof HttpError) && !(error instanceof ProviderError)) console.error(error);
      if (!res.headersSent) {
        if (parts[0] === 'r' || path === '/') html(status, page('Responder request', '<p>' + escapeMarkup(message) + '</p>'));
        else json(status, { error: message });
      }
    }
  });
  const timer = background ? setInterval(() => { work().catch(error => console.error('Handoff worker failed:', error)); }, 500) : null;
  return {
    server, work,
    async close() {
      clearInterval(timer);
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      try { await running; } finally { store.close(); }
    },
  };
}
