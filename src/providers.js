import twilio from 'twilio';
import { createHmac } from 'node:crypto';

export const escapeMarkup = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function say(...phrases) {
  const speech = phrases.map(escapeMarkup).join('<break time="550ms"/>');
  return '<Say voice="Polly.Joanna"><prosody rate="85%">' + speech + '</prosody></Say>';
}

export const responseXml = text => '<Response>' + say(text) + '<Hangup/></Response>';

export const isVoiceChannel = channel => channel === 'voice' || channel === 'whatsapp_voice';

function gatherXml(action, options, ...prompts) {
  return '<Response><Gather ' + options + ' action="' + escapeMarkup(action) + '">' + say(...prompts) +
    '</Gather>' + say('We did not receive a response. Goodbye.') + '<Hangup/></Response>';
}

export function trialVoicePath(config, code, step) {
  const path = `/hooks/twilio/voice/${code}/trial/${step}`;
  const token = createHmac('sha256', config.toolToken).update('twilio-trial:' + path).digest('hex');
  return `${path}/${token}`;
}

export function voiceGreeting(origin, code, action = origin + '/hooks/twilio/voice/' + code) {
  return gatherXml(action, 'input="dtmf" numDigits="1" timeout="8"',
    'Press 1 to hear the meeting request.', 'This is Mia.');
}

export function voiceBriefing(origin, incident, action = origin + '/hooks/twilio/voice/' + incident.code + '/answer') {
  const context = 'Reason: ' + incident.reason + '. Brief: ' + incident.brief;
  if (incident.mode === 'answer') {
    return gatherXml(action, 'input="speech" speechTimeout="auto" timeout="8"',
      context, 'Say your answer after the question.', incident.question);
  }
  const spokenCode = incident.code.toUpperCase().split('').join(', ');
  return responseXml(context + ' Open ' + origin.replace(/^https:\/\//, '') + ' and enter this responder code: ' +
    spokenCode + '. Use the meeting link on that page, then confirm once you are admitted.');
}

export class ProviderError extends Error {
  constructor(provider, status) {
    super(provider + (status ? ' returned HTTP ' + status : ' response could not be confirmed'));
    this.status = status;
  }
}

export function createProviders(config, fetch) {
  async function request(provider, url, options) {
    let response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000), redirect: 'error' });
    } catch {
      throw new ProviderError(provider);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderError(provider, response.status);
    }
    return response;
  }

  async function json(provider, url, options) {
    const response = await request(provider, url, options);
    try {
      return await response.json();
    } catch {
      throw new ProviderError(provider);
    }
  }

  const meetstream = (path, body) => json('MeetStream', 'https://api.meetstream.ai/api/v1' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Token ' + config.meetstreamKey, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  async function phone(resource, body) {
    const result = await json('Twilio', 'https://api.twilio.com/2010-04-01/Accounts/' +
      config.twilioSid + '/' + resource + '.json', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(config.twilioSid + ':' + config.twilioToken).toString('base64') },
      body: new URLSearchParams(body),
    });
    if (typeof result.sid !== 'string' || !result.sid) throw new ProviderError('Twilio');
    return result.sid;
  }

  const botPath = (id, action) => '/bots/' + encodeURIComponent(id) + '/' + action;

  async function notify(route, incident, meetingLink, routeName) {
    const responderLink = config.origin + '/r/' + incident.code;
    const statusCallback = config.origin + '/hooks/twilio/status/' + incident.code + '/' + encodeURIComponent(routeName);
    const intro = incident.mode === 'answer' ? 'MIA needs an answer for a live meeting.' : 'MIA needs you to join a live meeting.';
    const slackThread = route.channel === 'slack_api' && incident.mode === 'answer';
    const replyInstruction = route.channel === 'slack_api' ? ' Reply in this thread.' : route.channel === 'whatsapp' ?
      ' Reply directly to this message.' : '';
    const instruction = incident.question ? 'Question: ' + incident.question +
      replyInstruction : 'Acknowledge, join, and confirm when you are in.' + replyInstruction;
    const text = [intro, 'Reason: ' + incident.reason, 'Brief: ' + incident.brief,
      instruction, 'Meeting: ' + meetingLink, ...(slackThread ? [] : ['Respond: ' + responderLink])].join('\n');
    if (route.channel === 'slack' || route.channel === 'slack_api') {
      const slackText = value => value.replace(/[&<>]/g, char => escapeMarkup(char));
      const link = (label, url) => '<' + slackText(url.replace(/\|/g, '%7C')) + '|' + label + '>';
      const payload = {
        text: slackText(text),
        mrkdwn: false, unfurl_links: false, unfurl_media: false,
        blocks: [
          { type: 'section', text: { type: 'plain_text', text: [
            intro, 'Reason: ' + incident.reason, 'Brief: ' + incident.brief, instruction,
          ].join('\n') } },
          { type: 'section', text: { type: 'mrkdwn', verbatim: true,
            text: slackThread ? link('Open meeting', meetingLink)
              : link('Respond', responderLink) + '  ·  ' + link('Open meeting', meetingLink) } },
        ],
      };
      const headers = { 'Content-Type': 'application/json' };
      if (route.channel === 'slack_api') {
        const result = await json('Slack', 'https://slack.com/api/chat.postMessage', {
          method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + config.slackToken },
          body: JSON.stringify({ ...payload, channel: route.conversation }),
        });
        if (!result.ok) throw new ProviderError('Slack', 400);
        if (result.channel !== route.conversation || typeof result.ts !== 'string') throw new ProviderError('Slack');
        return result.channel + ':' + result.ts;
      }
      const response = await request('Slack', route.webhook, { method: 'POST', headers, body: JSON.stringify(payload) });
      await response.text();
      return null;
    }
    if (isVoiceChannel(route.channel)) {
      const whatsapp = route.channel === 'whatsapp_voice';
      const params = new URLSearchParams({
        From: whatsapp ? 'whatsapp:' + config.whatsappFrom : config.twilioFrom,
        To: whatsapp ? 'whatsapp:' + route.to : route.to,
      });
      if (route.twimlWebhook) {
        params.set('Url', config.origin + trialVoicePath(config, incident.code, 'start'));
        params.set('StatusCallback', statusCallback);
      } else {
        params.set('Twiml', voiceGreeting(config.origin, incident.code));
        params.set('Timeout', '20');
        params.set('StatusCallback', statusCallback);
        for (const event of ['initiated', 'ringing', 'answered', 'completed']) params.append('StatusCallbackEvent', event);
      }
      return phone('Calls', params);
    }
    if (route.channel === 'whatsapp') {
      const singleLine = value => value.replace(/\s+/g, ' ');
      const from = 'whatsapp:' + config.whatsappFrom;
      const to = 'whatsapp:' + route.to;
      if (route.sessionOnly) return phone('Messages', { From: from, To: to, Body: text, StatusCallback: statusCallback });
      const message = { From: from, To: to, StatusCallback: statusCallback, ContentSid: route.contentSid };
      if (!route.templateDefaults) {
        message.ContentVariables = JSON.stringify({
          1: singleLine(incident.reason + ' — ' + incident.brief),
          2: meetingLink, 3: responderLink, 4: singleLine(instruction),
        });
      }
      return phone('Messages', message);
    }
    const sms = text.length <= 1600 ? text : [
      intro, 'Reason: ' + incident.reason, 'Brief: ' + incident.brief, instruction, 'Meeting and response: ' + responderLink,
    ].join('\n');
    return phone('Messages', { From: config.twilioFrom, To: route.to, Body: sms, StatusCallback: statusCallback });
  }

  return {
    createAgent: body => meetstream('/mia', body),
    createBot: body => meetstream('/bots/create_bot', body),
    chat: (id, message) => meetstream(botPath(id, 'send_message'), { message }),
    status: id => meetstream(botPath(id, 'status')),
    leave: id => meetstream(botPath(id, 'remove_bot')),
    verifyTwilio: (path, signature, params) => Boolean(config.twilioToken && signature &&
      twilio.validateRequest(config.twilioToken, signature, config.origin + path, params)),
    notify,
  };
}

export function agentConfiguration(config) {
  const string = description => ({ type: 'string', description });
  const tool = (name, description, properties, required) => ({
    name, description, method: 'POST', url: config.origin + '/tools/' + name,
    headers: { Authorization: 'Bearer ' + config.toolToken },
    parameters: { type: 'object', properties, required },
    payload_args_only: true, speak_during_execution: false, speak_after_execution: false,
  });
  const triggers = Object.keys(config.policy.triggers).filter(trigger => trigger !== 'time_limit');
  const properties = {
    incident_key: string('Stable lowercase slug for this issue. Reuse the same key for all retries.'),
    trigger: { type: 'string', enum: triggers, description: 'What caused the escalation' },
    reason: string('One sentence describing why help is needed'),
    brief: string('One short factual sentence with the minimum context the responder needs'),
    question: string('The specific question to ask the responder for blocker_question'),
  };
  const reply = tool('reply', 'Post a brief answer into the meeting when there is no unresolved escalation.',
    { message: string('Meeting chat response') }, ['message']);
  const tools = [reply];
  if (triggers.length) tools.push(tool('request_human', 'Contact the configured responder for this incident.',
    properties, ['incident_key', 'trigger', 'reason', 'brief']));
  const key_source = config.miaKeySource ?? 'meetstream';
  return {
    agent_name: 'MIA Human Escalation and Live Handoff',
    mode: 'pipeline',
    model: {
      provider: 'openai', model: config.miaModel ?? 'gpt-4.1-mini', key_source, temperature: 0.1,
      system_prompt: [
        'You are MIA, a meeting assistant. Only act on direct requests addressed to MIA.',
        'For a request for a human to join, call request_human with explicit_human if configured.',
        'For other requests that need an approval or permission you do not have, use authority_limit if configured.',
        'If a participant asks you to contact someone for a specific blocker answer, use blocker_question and include the question.',
        'Use only the configured trigger enum. Never take a contact address from the meeting.',
        'Reuse the incident_key for the same issue. Include the minimum factual context. Do not include credentials or secrets.',
        'After requesting a human, end the turn. The service posts waiting, handoff, timeout, and responder answers.',
        'For other questions addressed to MIA, use reply once for a short response. If the service suppresses it, stop.',
        'If the participant has provided too little detail, ask a concise question through reply.',
      ].join(' '),
    },
    transcriber: { provider: 'deepgram', model: 'nova-3', key_source, language: config.miaLanguage ?? 'en' },
    voice: { provider: 'openai', model: 'tts-1', voice_id: 'alloy', key_source },
    agent: {
      response_modality: 'action', quiet_actions: true, tool_results_to_chat: false,
      custom_functions: tools,
    },
    wake_word: { enabled: true, words: ['MIA', 'Hey MIA'], timeout: 8 },
  };
}
