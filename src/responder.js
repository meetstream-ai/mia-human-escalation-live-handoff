import { escapeMarkup as e } from './providers.js';

export function page(title, content, withVoice = false) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)} · MIA</title>
<style>
:root{color-scheme:light;font-family:system-ui,sans-serif;background:#f2f5f2;color:#172923}
body{margin:0;padding:clamp(20px,6vw,64px) 16px}main{max-width:34rem;margin:0 auto;padding:clamp(20px,5vw,40px);
background:#fff;border:1px solid #cddad3;border-radius:16px}header{color:#32654f;font-weight:750;letter-spacing:.08em}
h1{font-size:clamp(1.65rem,5vw,2.45rem);line-height:1.1;margin:.65em 0 .4em}p{line-height:1.55;overflow-wrap:anywhere}
dl{background:#eff5f1;border-radius:10px;padding:14px 16px;margin:20px 0}dt{font-weight:700}dd{margin:0 0 .6rem;overflow-wrap:anywhere}dd:last-child{margin:0}
a,button{display:inline-block;background:#174d37;color:#fff;border:0;border-radius:7px;padding:11px 14px;
font:inherit;font-weight:650;text-decoration:none;cursor:pointer}a.secondary{background:#e4eee8;color:#174d37}
form{margin:12px 0 0}label{display:block;font-weight:650;margin-bottom:6px}
input,textarea{box-sizing:border-box;width:100%;max-width:100%;padding:10px;border:1px solid #647d70;border-radius:6px;font:inherit;margin-bottom:8px}
a:focus-visible,button:focus-visible,input:focus-visible,textarea:focus-visible{outline:3px solid #29794f;outline-offset:3px}
[hidden]{display:none!important}
.voice-controls{margin:16px 0}.voice-controls button{background:#e4eee8;color:#174d37;margin:0 8px 6px 0}.voice-controls p{margin:8px 0}
</style>${withVoice ? '<script src="/responder-voice.js" defer></script>' : ''}</head><body><main><header>MIA</header><h1>${e(title)}</h1>${content}</main></body></html>`;
}

export const codePage = () => page('Open a responder request',
  '<form method="post"><label for="code">Responder code</label><input id="code" name="code" required autocomplete="off" maxlength="40"><button>Open request</button></form>');

export function responderPage(item, meeting) {
  const action = (value, label) => `<form method="post"><button name="action" value="${value}">${label}</button></form>`;
  const link = `<a class="secondary" href="${e(meeting.link)}" target="_blank" rel="noopener noreferrer">Open meeting</a>`;
  const details = '<dl><dt>Reason</dt><dd id="voice-reason">' + e(item.reason) + '</dd><dt>Handoff brief</dt><dd id="voice-brief">' +
    e(item.brief) + '</dd>' + (item.question ? '<dt>Question</dt><dd id="voice-question">' + e(item.question) + '</dd>' : '') + '</dl>';
  const voice = '<section class="voice-controls" aria-label="Browser voice" hidden>' +
    '<button type="button" id="voice-play" hidden>Start voice briefing</button>' +
    '<button type="button" id="voice-dictate" hidden>Speak answer</button>' +
    '<p id="voice-disclosure" hidden>Your browser may use its speech service. Review the transcript before sending.</p>' +
    '<p id="voice-status" role="status" aria-live="polite"></p></section>';
  if (item.state === 'timed_out') {
    return page('Request closed', '<p>The response window or the live meeting has ended.</p>');
  }
  if (item.state === 'handed_off') {
    return page(item.resolution === 'joined' ? 'Handoff confirmed' : 'Answer received',
      item.resolution === 'joined' ? '<p>MIA is leaving the meeting.</p>' : '<p>MIA will share your answer in meeting chat.</p>');
  }
  if (item.mode === 'answer') {
    return page('Answer a meeting blocker', details + voice + link +
      '<form method="post"><label for="answer">Reply to the meeting</label><textarea id="answer" name="answer" rows="4" maxlength="600" required></textarea><button name="action" value="answer">Send answer</button></form>', true);
  }
  if (item.state === 'pending') {
    return page('Join a live meeting', details + voice + '<p>Acknowledge first, then join the meeting and confirm when you’re in.</p>' + action('ack', 'Acknowledge'), true);
  }
  return page('Confirm your handoff', details + '<p>Open the meeting. Once admitted, confirm below to have MIA yield.</p>' +
    link + action('join', 'I’m in the meeting'));
}
