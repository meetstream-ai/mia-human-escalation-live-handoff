import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { agentConfiguration, isVoiceChannel } from './providers.js';

const liveStatuses = new Set(['inmeeting', 'recording', 'recordingpermissionallowed']);
const endStatuses = new Set([
  'stopped', 'kicked', 'denied', 'notallowed', 'failed', 'error', 'mediaprocessing', 'done', 'mediaexpired', 'cancelled',
]);
const stopStates = new Set(['stopped', 'force_stopped', 'cancelled']);
const voiceCode = () => randomBytes(8).toString('hex');
const fingerprint = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function shortText(value, name, max = 300) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!text || text.length > max) throw new HttpError(400, name + ' must be 1–' + max + ' characters.');
  return text;
}

function meetingUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (host === 'meet.google.com' || host === 'zoom.us' || host.endsWith('.zoom.us') ||
       host === 'teams.microsoft.com' || host === 'teams.live.com') && url.pathname !== '/' &&
      url.href.length <= 1500) return url.href;
  } catch {
    // Report unsupported and malformed meeting links uniformly.
  }
  throw new HttpError(400, 'Provide a Google Meet, Zoom, or Microsoft Teams HTTPS meeting link.');
}

export function coordinator(store, providers, config, now) {
  const { get, all, run, atomic } = store;
  const policy = config.policy;
  const meeting = id => get('SELECT * FROM meetings WHERE id = ?', id);
  const byBot = id => get('SELECT * FROM meetings WHERE bot_id = ?', id);
  const incident = code => get('SELECT * FROM incidents WHERE code = ?', code);
  const isOpen = item => item?.state === 'pending' || item?.state === 'accepted';
  const active = id => get("SELECT * FROM incidents WHERE meeting_id = ? AND state IN ('pending', 'accepted')", id);
  const publicMeeting = ({ callback_token, next_poll, ...rest }) => rest;
  let agentProvisioning;

  async function provisionAgent(refresh = false) {
    if (agentProvisioning) return agentProvisioning;
    const body = agentConfiguration(config);
    const key = fingerprint(config.meetstreamKey, body);
    if (!refresh) {
      const prior = get('SELECT agent_id FROM agent_configs WHERE fingerprint = ?', key);
      if (prior) return prior.agent_id;
    }
    agentProvisioning = (async () => {
      const result = await providers.createAgent(body);
      if (typeof result.agent_config_id !== 'string' || !result.agent_config_id) {
        throw new HttpError(502, 'MeetStream did not return an agent config ID.');
      }
      run(`INSERT INTO agent_configs (fingerprint, agent_id) VALUES (?, ?)
        ON CONFLICT(fingerprint) DO UPDATE SET agent_id = excluded.agent_id`, key, result.agent_config_id);
      return result.agent_config_id;
    })().finally(() => { agentProvisioning = undefined; });
    return agentProvisioning;
  }

  function textReplyBinding(channel, sender) {
    return fingerprint(channel, channel === 'slack_api' ? config.slackTeamId : config.twilioSid,
      channel === 'whatsapp' ? config.whatsappFrom : null, sender);
  }

  function bindRoute(route) {
    if (!route) return null;
    const { channel, replyUser, to, conversation, webhook, contentSid, sessionOnly, templateDefaults } = route;
    const reply = channel === 'slack_api' ? textReplyBinding(channel, replyUser)
      : channel === 'whatsapp' ? textReplyBinding(channel, 'whatsapp:' + to) : null;
    const sender = channel === 'slack' || channel === 'slack_api' ? null
      : channel === 'whatsapp' || channel === 'whatsapp_voice' ? config.whatsappFrom : config.twilioFrom;
    return { channel, reply, twimlWebhook: route.twimlWebhook === true, target: fingerprint(channel, conversation, webhook, to, contentSid,
      sessionOnly, sender, reply, isVoiceChannel(channel) || channel === 'sms' ? config.twilioSid : null,
      ...(templateDefaults ? [true] : [])) };
  }

  atomic(() => {
    const legacy = all(`SELECT deliveries.code, deliveries.route, deliveries.status, deliveries.provider_id
      FROM incident_deliveries AS deliveries
      JOIN incidents ON incidents.code = deliveries.code
      WHERE deliveries.binding IS NULL AND incidents.state IN ('pending', 'accepted')`);
    for (const item of legacy) {
      const binding = bindRoute(config.routes[item.route]);
      const previousSlackMessage = /^[CDG][A-Z0-9]+:\d+\.\d+$/.test(item.provider_id ?? '');
      const browserLinkExposed = previousSlackMessage ||
        (binding?.channel === 'slack_api' && ['sent', 'unknown'].includes(item.status));
      if (binding || browserLinkExposed) {
        run('UPDATE incident_deliveries SET binding = ? WHERE code = ? AND route = ?',
          JSON.stringify({ ...binding, browserLinkExposed }), item.code, item.route);
      }
    }
  });

  function enqueue(id, kind, payload) {
    run('INSERT INTO outbox (meeting_id, kind, payload, due) VALUES (?, ?, ?, ?)', id, kind, JSON.stringify(payload), now());
  }

  function chat(id, message, options = {}) {
    enqueue(id, 'chat', { message, ...options });
  }

  function record(code, kind, { route = null, source = null, detail = null } = {}) {
    run('INSERT INTO incident_events (code, at, kind, route, source, detail) VALUES (?, ?, ?, ?, ?, ?)',
      code, now(), kind, route, source, detail);
  }

  function cancelStages(code, detail) {
    const cancelled = all(`UPDATE incident_deliveries SET status = 'cancelled'
      WHERE code = ? AND wait_ms IS NOT NULL AND status IN ('scheduled', 'queued') RETURNING route`, code);
    if (!cancelled.length) return;
    run(`UPDATE outbox SET status = 'cancelled' WHERE kind = 'notify' AND status = 'queued'
      AND json_extract(payload, '$.code') = ?`, code);
    run(`UPDATE incidents SET delivery = 'cancelled' WHERE code = ? AND route IN
      (SELECT route FROM incident_deliveries WHERE code = ? AND status = 'cancelled')`, code, code);
    for (const { route } of cancelled) record(code, 'stage_cancelled', { route, detail });
  }

  function queueStage(item, route) {
    run("UPDATE incident_deliveries SET status = 'queued' WHERE code = ? AND route = ?", item.code, route);
    run('UPDATE incidents SET deadline = 0 WHERE code = ?', item.code);
    enqueue(item.meeting_id, 'notify', { code: item.code, route });
    record(item.code, 'stage_queued', { route });
  }

  function startResponseWindow(code, route, waitMs) {
    const deadline = now() + waitMs;
    run('UPDATE incidents SET deadline = ? WHERE code = ?', deadline, code);
    record(code, 'response_window_started', { route, detail: new Date(deadline).toISOString() });
  }

  function yieldMeeting(id) {
    run("UPDATE meetings SET status = 'yielding' WHERE id = ?", id);
    enqueue(id, 'leave', {});
  }

  function end(id) {
    if (meeting(id).status === 'ended') return;
    for (const { code } of all('SELECT code FROM incidents WHERE meeting_id = ?', id)) {
      record(code, 'meeting_left');
      cancelStages(code, 'meeting ended');
    }
    run("UPDATE meetings SET status = 'ended' WHERE id = ?", id);
    run(`UPDATE incidents SET state = 'timed_out', resolution = 'meeting_ended'
      WHERE meeting_id = ? AND state IN ('pending', 'accepted')`, id);
  }

  function markLive(id) {
    run("UPDATE meetings SET status = 'live', live_at = ? WHERE id = ? AND status = 'joining'", now(), id);
  }

  function expire(item) {
    if (!isOpen(item) || !item.deadline || item.deadline > now()) return false;
    const id = item.meeting_id;
    if (item.state === 'pending') {
      const next = get("SELECT route FROM incident_deliveries WHERE code = ? AND status = 'scheduled' ORDER BY rowid LIMIT 1", item.code);
      if (next) {
        queueStage(item, next.route);
        return true;
      }
    }
    const resolution = item.state === 'accepted' ? 'handoff_timeout' : 'ack_timeout';
    run("UPDATE incidents SET state = 'timed_out', resolution = ? WHERE code = ?", resolution, item.code);
    record(item.code, 'incident_timed_out', { detail: resolution });
    if (meeting(id).status === 'live') {
      const status = item.state === 'accepted' ? 'The responder acknowledged but did not confirm in time.'
        : 'No responder acknowledged in time.';
      chat(id, status + (policy.fallback === 'leave' ? ' MIA will leave the meeting.'
        : ' MIA is available again. Please follow up with your team.'), { timelineCode: item.code });
      if (policy.fallback === 'leave') yieldMeeting(id);
    }
    return true;
  }

  function addIncident(id, input) {
    const { key, trigger, reason, brief, question } = input;
    const duplicate = get('SELECT * FROM incidents WHERE meeting_id = ? AND incident_key = ?', id, key);
    if (duplicate) return duplicate;
    const existing = active(id);
    if (existing) {
      run('INSERT INTO incident_aliases (meeting_id, incident_key, code) VALUES (?, ?, ?)', id, key, existing.code);
      return existing;
    }
    const routing = policy.triggers[trigger];
    const stages = routing.stages ?? [routing].flat().map(route => ({ route, waitSeconds: null }));
    const staged = Boolean(routing.stages);
    const code = voiceCode();
    const mode = trigger === 'blocker_question' ? 'answer' : 'join';
    run(`INSERT INTO incidents (code, meeting_id, incident_key, trigger, route, mode, reason, brief, question,
      state, deadline, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    code, id, key, trigger, stages[0].route, mode, reason, brief, question, staged ? 0 : now() + policy.ackSeconds * 1000, now());
    const item = { code, meeting_id: id };
    record(code, 'incident_opened', { detail: trigger });
    for (const { route, waitSeconds } of stages) {
      const binding = bindRoute(config.routes[route]);
      run('INSERT INTO incident_deliveries (code, route, binding, status, wait_ms) VALUES (?, ?, ?, ?, ?)',
        code, route, binding && JSON.stringify(binding), staged ? 'scheduled' : 'queued', staged ? waitSeconds * 1000 : null);
      if (staged) record(code, 'stage_scheduled', { route });
      else enqueue(id, 'notify', { code, route });
    }
    if (staged) queueStage(item, stages[0].route);
    chat(id, mode === 'answer' ? 'I’m asking a responder for the blocker information. I’ll pause here.'
      : 'I’m asking a human to join. I’ll pause here while we wait.', { code, state: 'pending' });
    return incident(code);
  }

  function checkDue() {
    atomic(() => {
      // A restarted worker may find a claimed dispatch with an unknown outcome.
      // Give that stage a response window and never resend it.
      const interrupted = all(`SELECT incidents.code, deliveries.route, deliveries.wait_ms
        FROM incidents JOIN incident_deliveries AS deliveries ON deliveries.code = incidents.code
        WHERE incidents.state = 'pending' AND incidents.deadline = 0
          AND deliveries.wait_ms IS NOT NULL AND deliveries.status = 'unknown'
          AND deliveries.rowid = (SELECT MAX(previous.rowid) FROM incident_deliveries AS previous
            WHERE previous.code = incidents.code AND previous.status != 'scheduled')`);
      for (const item of interrupted) {
        record(item.code, 'provider_unconfirmed', { route: item.route, detail: 'worker restarted during dispatch' });
        startResponseWindow(item.code, item.route, item.wait_ms);
      }
      for (const item of all("SELECT * FROM incidents WHERE state IN ('pending', 'accepted') AND deadline > 0 AND deadline <= ?", now())) {
        expire(item);
      }
      if (!policy.liveLimitSeconds) return;
      const candidates = all(`SELECT id FROM meetings WHERE status = 'live' AND live_at <= ?
        AND NOT EXISTS (SELECT 1 FROM incidents WHERE meeting_id = meetings.id
          AND (incident_key = '@elapsed' OR state IN ('pending', 'accepted')))`,
      now() - policy.liveLimitSeconds * 1000);
      for (const { id } of candidates) {
        addIncident(id, {
          key: '@elapsed', trigger: 'time_limit', reason: 'MIA reached its configured live meeting time limit.',
          brief: 'Join the meeting and take over from MIA.', question: null,
        });
      }
    });
  }

  async function create(input) {
    const link = meetingUrl(input.meetingLink);
    const agentId = config.agentId ?? await provisionAgent();
    const id = randomUUID();
    const token = randomBytes(24).toString('hex');
    run(`INSERT INTO meetings (id, callback_token, link, status, created_at, next_poll)
      VALUES (?, ?, ?, 'joining', ?, ?)`, id, token, link, now(), now());
    try {
      const result = await providers.createBot({
        meeting_link: link, bot_name: 'MIA', video_required: false, agent_config_id: agentId,
        callback_url: config.origin + '/hooks/meetstream/' + id + '/' + token,
        custom_attributes: { handoff_meeting_id: id },
      });
      if (!result.bot_id) throw new Error('MeetStream did not return a bot ID');
      run('UPDATE meetings SET bot_id = ? WHERE id = ? AND (bot_id IS NULL OR bot_id = ?)', result.bot_id, id, result.bot_id);
      return publicMeeting(meeting(id));
    } catch (error) {
      if (error.status >= 400 && error.status < 500) atomic(() => end(id));
      throw new HttpError(502, 'MeetStream bot creation could not be confirmed. Meeting record: ' + id);
    }
  }

  function lifecycle(row, data) {
    atomic(() => {
      const id = row.id;
      const current = meeting(id);
      const bot = data.bot_id;
      if (typeof bot !== 'string' || !bot || (current.bot_id && current.bot_id !== bot)) return;
      if (!current.bot_id) run('UPDATE meetings SET bot_id = ? WHERE id = ?', bot, id);
      const event = data.bot_event ?? data.event;
      if (event === 'bot.inmeeting' || event === 'bot.recording') markLive(id);
      if (data.event === 'bot.stopped' || ['bot.stopped', 'bot.kicked', 'bot.denied', 'bot.failed', 'bot.notallowed', 'bot.done'].includes(event)) end(id);
    });
  }

  function requestHuman(id, input) {
    const key = shortText(input.incident_key, 'incident_key', 64);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) throw new HttpError(400, 'Use a lowercase slug for incident_key.');
    const trigger = input.trigger;
    if (trigger === 'time_limit' || typeof trigger !== 'string' || !Object.hasOwn(policy.triggers, trigger)) {
      throw new HttpError(400, 'This trigger is disabled.');
    }
    const reason = shortText(input.reason, 'reason', 160);
    const brief = shortText(input.brief, 'brief', 240);
    const question = trigger === 'blocker_question' ? shortText(input.question, 'question', 240) : null;
    return atomic(() => {
      expire(active(id));
      const prior = get('SELECT * FROM incidents WHERE meeting_id = ? AND incident_key = ?', id, key);
      if (prior) return prior;
      const alias = get('SELECT code FROM incident_aliases WHERE meeting_id = ? AND incident_key = ?', id, key);
      if (alias) return incident(alias.code);
      if (meeting(id).status !== 'live') return null;
      return addIncident(id, { key, trigger, reason, brief, question });
    });
  }

  function reply(id, input) {
    const message = shortText(input.message, 'message', 1000);
    return atomic(() => {
      expire(active(id));
      if (meeting(id).status !== 'live' || active(id)) return false;
      chat(id, message, { normal: true });
      return true;
    });
  }

  function respond(code, action, answer, source = 'responder_page') {
    const result = atomic(() => {
      const item = incident(code);
      if (!item) return { status: 404, message: 'Responder link not found.' };
      const id = item.meeting_id;
      expire(item);
      const current = incident(code);
      if (current.state === 'handed_off' &&
          ((action === 'join' && current.resolution === 'joined') || (action === 'answer' && current.resolution === 'answer'))) return current;
      if (!isOpen(current) || meeting(id).status !== 'live') return { status: 409, message: 'This request has closed.' };
      if (action === 'ack') {
        if (current.state === 'pending') {
          run("UPDATE incidents SET state = 'accepted', deadline = ? WHERE code = ?", now() + policy.handoffSeconds * 1000, code);
          record(code, 'responder_acknowledged', { source });
          cancelStages(code, 'responder acknowledged');
          chat(id, 'A responder acknowledged. MIA will stay paused.', { code, state: 'accepted' });
        }
      } else if (action === 'join' && item.mode === 'join' && current.state === 'accepted') {
        run("UPDATE incidents SET state = 'handed_off', resolution = 'joined' WHERE code = ?", code);
        record(code, 'join_confirmed', { source });
        chat(id, 'The responder confirmed they joined. MIA is handing over and leaving.', { timelineCode: code });
        yieldMeeting(id);
      } else if (action === 'answer' && item.mode === 'answer') {
        run("UPDATE incidents SET state = 'handed_off', resolution = 'answer', answer = ? WHERE code = ?", answer, code);
        record(code, 'answer_received', { source });
        cancelStages(code, 'answer received');
        chat(id, 'Responder’s answer to “' + item.question + '”\n' + answer, { responderAnswer: true, timelineCode: code });
      } else {
        return { status: 409, message: 'Acknowledge the request before confirming that you joined.' };
      }
      return incident(code);
    });
    if (result.status) throw new HttpError(result.status, result.message);
    return result;
  }

  function captureTextReply(channel, reference, sender, text) {
    if (typeof reference !== 'string' || typeof sender !== 'string' || typeof text !== 'string') return;
    const delivery = get(`SELECT deliveries.code, incidents.mode FROM incident_deliveries AS deliveries
      JOIN incidents ON incidents.code = deliveries.code
      WHERE deliveries.provider_id = ? AND deliveries.status IN ('sending', 'sent', 'unknown')
        AND incidents.state IN ('pending', 'accepted') AND json_extract(deliveries.binding, '$.reply') = ?`,
    reference, textReplyBinding(channel, sender));
    if (!delivery) return;
    try {
      const answer = shortText(text, 'response', 600);
      respond(delivery.code, delivery.mode === 'answer' ? 'answer' : 'ack', answer,
        channel === 'slack_api' ? 'slack' : channel);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }

  function captureDeliveryStatus(code, route, input) {
    const call = typeof input.CallSid === 'string' && input.CallSid;
    const sid = call || input.MessageSid;
    const status = call ? input.CallStatus : input.MessageStatus ?? input.SmsStatus;
    const acceptedStatuses = call
      ? ['queued', 'initiated', 'ringing', 'in-progress', 'completed', 'busy', 'no-answer', 'failed', 'canceled']
      : ['accepted', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed', 'read', 'canceled'];
    if (typeof sid !== 'string' || !sid || !acceptedStatuses.includes(status)) return;
    atomic(() => {
      const delivery = get('SELECT binding, provider_id, status FROM incident_deliveries WHERE code = ? AND route = ?', code, route);
      if (!delivery || !['sending', 'sent', 'unknown'].includes(delivery.status) ||
          (delivery.provider_id && delivery.provider_id !== sid)) return;
      const channel = JSON.parse(delivery.binding)?.channel;
      if (call ? !isVoiceChannel(channel) : !['whatsapp', 'sms'].includes(channel)) return;
      if (!delivery.provider_id) {
        run('UPDATE incident_deliveries SET provider_id = ? WHERE code = ? AND route = ?', sid, code, route);
        run('UPDATE incidents SET provider_id = ? WHERE code = ? AND route = ?', sid, code, route);
      }
      const seen = get(`SELECT id FROM incident_events WHERE code = ? AND route = ?
        AND kind = 'provider_delivery_status' AND detail = ?`, code, route, status);
      if (!seen) record(code, 'provider_delivery_status', { route, source: 'twilio', detail: status });
    });
  }

  function voiceIncident(code, callSid, trial = false) {
    const item = incident(code);
    if (!item) return null;
    const delivery = all('SELECT * FROM incident_deliveries WHERE code = ?', code).find(row => {
      const binding = JSON.parse(row.binding);
      return isVoiceChannel(binding?.channel ?? config.routes[row.route]?.channel) &&
        ['sending', 'sent', 'unknown'].includes(row.status) &&
        (trial ? binding?.twimlWebhook === true && row.provider_id === callSid
          : !row.provider_id || row.provider_id === callSid);
    });
    return delivery ? item : null;
  }

  async function poll() {
    const rows = all(`SELECT * FROM meetings WHERE bot_id IS NOT NULL AND status IN ('joining', 'live', 'yielding')
      AND next_poll <= ? ORDER BY next_poll LIMIT 12`, now());
    await Promise.all(rows.map(async row => {
      run('UPDATE meetings SET next_poll = ? WHERE id = ?', now() + 15000, row.id);
      try {
        const status = String((await providers.status(row.bot_id)).status).toLowerCase();
        atomic(() => {
          if (liveStatuses.has(status)) markLive(row.id);
          if (endStatuses.has(status)) end(row.id);
        });
      } catch (error) {
        if (error.status === 404) atomic(() => end(row.id));
      }
    }));
  }

  async function dispatch() {
    for (let count = 0; count < 50; count++) {
      const action = atomic(() => {
        const job = get("SELECT * FROM outbox WHERE status = 'queued' AND due <= ? ORDER BY id LIMIT 1", now());
        if (!job) return null;
        run("UPDATE outbox SET status = 'sending' WHERE id = ?", job.id);
        const payload = JSON.parse(job.payload);
        if (job.kind === 'notify') {
          payload.route ??= incident(payload.code).route;
          run("UPDATE incident_deliveries SET status = 'sending' WHERE code = ? AND route = ?", payload.code, payload.route);
          run("UPDATE incidents SET delivery = 'sending' WHERE code = ? AND route = ?", payload.code, payload.route);
          record(payload.code, 'dispatch_started', { route: payload.route });
        }
        return { job, payload };
      });
      if (!action) return;
      const { job, payload } = action;
      const row = meeting(job.meeting_id);
      let status = 'skipped';
      let providerId = null;
      let failure = null;
      try {
        if (job.kind === 'notify') {
          const item = incident(payload.code);
          if (row.status === 'live' && item.state === 'pending' && (!item.deadline || item.deadline > now())) {
            const route = config.routes[payload.route];
            const delivery = get('SELECT binding FROM incident_deliveries WHERE code = ? AND route = ?', payload.code, payload.route);
            const binding = delivery?.binding && JSON.parse(delivery.binding);
            const configured = bindRoute(route);
            if (!binding || !configured || binding.target !== configured.target ||
                Boolean(binding.twimlWebhook) !== configured.twimlWebhook) {
              throw new HttpError(400, 'Configured delivery route changed.');
            }
            providerId = await providers.notify(route, item, row.link, payload.route);
            status = 'sent';
          }
        } else if (job.kind === 'leave') {
          if (row.status !== 'ended') {
            const result = await providers.leave(row.bot_id);
            if (stopStates.has(result.status)) atomic(() => end(row.id));
            status = stopStates.has(result.status) ? 'sent' : 'queued';
          }
        } else if (row.status !== 'ended' &&
            (!payload.normal || (row.status === 'live' && !active(row.id))) &&
            (!payload.code || incident(payload.code)?.state === payload.state)) {
          await providers.chat(row.bot_id, payload.message);
          status = 'sent';
        }
      } catch (error) {
        failure = error instanceof HttpError ? error.message : error.status ? 'HTTP ' + error.status : null;
        const rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
        if (job.kind === 'leave' && error.status === 404) {
          atomic(() => end(row.id));
        } else if (job.kind === 'chat' && payload.responderAnswer && error.status === 429 && (payload.retries ?? 0) < 3) {
          payload.retries = (payload.retries ?? 0) + 1;
          status = 'queued';
        } else {
          status = job.kind === 'leave' ? 'queued' : rejected ? 'failed' : 'unknown';
        }
      }
      atomic(() => {
        run('UPDATE outbox SET status = ?, due = ?, payload = ? WHERE id = ?', status, now() + 5000, JSON.stringify(payload), job.id);
        if (job.kind === 'notify') {
          run('UPDATE incident_deliveries SET status = ?, provider_id = COALESCE(?, provider_id) WHERE code = ? AND route = ?',
            status, providerId, payload.code, payload.route);
          run('UPDATE incidents SET delivery = ?, provider_id = COALESCE(?, provider_id) WHERE code = ? AND route = ?',
            status, providerId, payload.code, payload.route);
          record(payload.code, {
            sent: 'provider_accepted', failed: 'provider_failed', unknown: 'provider_unconfirmed', skipped: 'dispatch_skipped',
          }[status], { route: payload.route, detail: failure });
          const item = incident(payload.code);
          const stage = get('SELECT wait_ms FROM incident_deliveries WHERE code = ? AND route = ?', payload.code, payload.route);
          if (stage?.wait_ms && item.state === 'pending' && !item.deadline && status !== 'skipped') {
            if (status === 'failed') {
              run('UPDATE incidents SET deadline = ? WHERE code = ?', now(), item.code);
              expire(incident(item.code));
            } else {
              startResponseWindow(item.code, payload.route, stage.wait_ms);
            }
          }
        }
        const timelineCode = payload.timelineCode ?? payload.code;
        if (job.kind === 'chat' && timelineCode) {
          record(timelineCode, {
            sent: 'meeting_chat_accepted', failed: 'meeting_chat_failed', unknown: 'meeting_chat_unconfirmed',
            queued: 'meeting_chat_retry_scheduled', skipped: 'meeting_chat_skipped',
          }[status], { detail: payload.responderAnswer ? 'responder_answer' : failure });
        }
      });
    }
  }

  return {
    create, provisionAgent, meeting, byBot, lifecycle, requestHuman, reply, respond, captureTextReply, captureDeliveryStatus, voiceIncident,
    checkDue, poll, dispatch,
    responderIncident(code) {
      const item = incident(code);
      if (item?.mode === 'answer') {
        const bindings = all('SELECT binding FROM incident_deliveries WHERE code = ?', code)
          .map(row => JSON.parse(row.binding)).filter(Boolean);
        if (bindings.some(binding => binding.browserLinkExposed) ||
            bindings.every(binding => binding.channel === 'slack_api')) return null;
      }
      if (isOpen(item) && item.deadline && item.deadline <= now() && (item.state === 'accepted' ||
          !get("SELECT route FROM incident_deliveries WHERE code = ? AND status = 'scheduled' LIMIT 1", code))) {
        return { ...item, state: 'timed_out' };
      }
      return item;
    },
    inspect(id) {
      const row = meeting(id);
      if (!row) throw new HttpError(404, 'Meeting not found.');
      const incidents = all('SELECT * FROM incidents WHERE meeting_id = ? ORDER BY created_at, rowid', id).map(item => ({
        ...item,
        deliveries: all('SELECT route, status, provider_id, wait_ms FROM incident_deliveries WHERE code = ? ORDER BY rowid', item.code),
        timeline: all('SELECT at, kind, route, source, detail FROM incident_events WHERE code = ? ORDER BY id', item.code),
      }));
      return { ...publicMeeting(row), incidents,
        effects: all('SELECT kind, status FROM outbox WHERE meeting_id = ? ORDER BY id', id) };
    },
    stop(id) {
      atomic(() => {
        const row = meeting(id);
        if (!row) throw new HttpError(404, 'Meeting not found.');
        if (!row.bot_id && row.status !== 'ended') throw new HttpError(409, 'MeetStream has not provided a bot ID yet.');
        if (row.status === 'ended' || row.status === 'yielding') return;
        const item = active(id);
        if (item) {
          record(item.code, 'operator_stopped');
          cancelStages(item.code, 'operator stopped');
        }
        run(`UPDATE incidents SET state = 'timed_out', resolution = 'operator_stopped'
          WHERE meeting_id = ? AND state IN ('pending', 'accepted')`, id);
        yieldMeeting(id);
      });
      return publicMeeting(meeting(id));
    },
  };
}
