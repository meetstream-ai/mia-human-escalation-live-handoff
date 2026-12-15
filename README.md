# MIA Human Escalation and Live Handoff

MIA listens in a Google Meet, Zoom, or Microsoft Teams meeting. A participant can ask it to invite a human or to get an answer to a blocker. For staged escalation, MIA starts with Slack, follows up on WhatsApp, and calls if nobody responds. It sends at most one notification per stage and cancels the remaining stages when a responder answers or acknowledges.

An invitation includes the reason, a short handoff brief, and access to the meeting link. The responder acknowledges, joins the meeting, and selects **I’m in the meeting**. MIA then stops answering and leaves. For a blocker question, the responder can type an answer on the response page or speak it on the phone. MIA relays the answer into meeting chat and can continue helping.

## Run locally

Requires Node.js 24+, a [MeetStream API key](https://app.meetstream.ai/), a public HTTPS origin for callbacks, and credentials for the channels you enable.

```sh
git clone https://github.com/meetstream-ai/mia-human-escalation-live-handoff.git
cd mia-human-escalation-live-handoff
npm ci
npm run ctl -- setup
```

1. Edit **`handoff.config.json`**. Fill in `publicBaseUrl`, `meetstream.apiKey`, and `slack.webhookUrl` for the Slack starter. Setup generates the two local API tokens. An HTTPS tunnel such as `ngrok http 8080` can supply the public origin for a local run. [Create a Slack incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/)
2. Run `npm start`. In a second terminal, run `npm run ctl -- doctor` to check the configuration and public endpoint. Run `join` below and admit MIA if the meeting has a lobby.

```sh
npm run ctl -- join 'https://meet.google.com/abc-defg-hij'
npm run ctl -- status <meeting-id>
npm run ctl -- timeline <meeting-id>
npm run ctl -- stop <meeting-id>
```

The first `join` creates the hosted MIA agent. The service reuses it across restarts while its settings match. The CLI uses the `id` from the join response. To use an existing hosted agent, add `meetstream.agentId` to the same file. If your workspace uses its own model keys, set `meetstream.keySource` to `user` and configure the OpenAI and Deepgram integrations in MeetStream. [MeetStream model keys](https://docs.meetstream.ai/guides/mia/pricing-and-keys)

For Slack → WhatsApp → phone, run `npm run ctl -- setup --staged` in place of `setup` on a fresh clone. Fill in the same starter fields, the `twilio` section, and `routing.recipients.support_whatsapp.contentSid`. Enter your destination once in `twilio.responderNumber`, in E.164 format such as `+15551234567`. Both WhatsApp and phone use it. Each recipient can override it with `to`. Edit waits and fallback under `routing` in the same file, then restart. Running `setup` again preserves your file.

For a Twilio One Console trial, use a supplied Content SID and set `templateDefaults` to `true` on the WhatsApp recipient. Set `twimlWebhook` to `true` on the phone recipient. The trial sends Twilio’s sample message and requires a paired, verified destination and the trial sender numbers. [Twilio trial WhatsApp](https://www.twilio.com/docs/usage/trials/try-out-whatsapp) · [Twilio trial voice](https://www.twilio.com/docs/usage/trials/try-out-voice)

Deployments can point `MIA_CONFIG_FILE` to a private JSON file outside the checkout. Existing `.env` and `routes.json` deployments are supported when the consolidated file is absent. Keep the real `handoff.config.json` private. The repository includes [a blank example](handoff.config.example.json).

## Configure a responder

| Channel | Recipient configuration | Responder flow |
| --- | --- | --- |
| Slack | `channel: "slack"` with `slack.webhookUrl` | Open the responder link from the configured channel |
| Slack with replies | `channel: "slack_api"`, `conversation` with a Slack conversation ID, and `replyUser` with the authorized responder’s Slack user ID | Reply in the incident message’s thread to answer a blocker or acknowledge a join request. Open the responder link to confirm joining |
| SMS | `channel: "sms"` with Twilio credentials and an SMS-capable `twilio.voiceFrom` | Open the responder link from the text |
| WhatsApp | `channel: "whatsapp"`, an approved `contentSid`, Twilio credentials, and `twilio.whatsappFrom` | Use WhatsApp’s **Reply** action on the original incident message to answer or acknowledge, or open the responder link |
| Phone | `channel: "voice"` with Twilio credentials and a voice-capable `twilio.voiceFrom` | Press **1** before MIA shares the briefing. For a join request, enter the spoken code on the responder page. For a blocker, speak after the prompt |
| WhatsApp call | `channel: "whatsapp_voice"` with a voice-enabled WhatsApp Business sender as `twilio.whatsappFrom` and the recipient’s WhatsApp call permission | The same keypad and spoken-answer flow runs inside WhatsApp |

For a custom approved WhatsApp template, use these four content variables in order. Use sample URLs from your own test environment when registering the template.

```text
MIA needs your help in a live meeting.
Context: {{1}}
Meeting: {{2}}
Respond here: {{3}}
Request: {{4}}
Please respond while the meeting is live.
```

[Slack incoming webhooks](https://api.slack.com/messaging/webhooks) · [Twilio message templates](https://www.twilio.com/docs/content/send-templates-created-with-the-content-template-builder) · [Twilio outbound calls](https://www.twilio.com/docs/voice/api/call-resource)

### Receive answers in Slack and WhatsApp

To receive native Slack thread replies, set the Slack recipient's `channel` to `slack_api` and add its `conversation` and `replyUser` IDs under `routing.recipients`. The starter’s incoming webhook mode uses the responder page.

1. Install a Slack app with `chat:write` and the history scope for the conversation type. Add the app to the conversation. In the config, set `slack.botToken`, `slack.signingSecret`, and `slack.teamId`. Subscribe to the appropriate message event and point Event Subscriptions to `/hooks/slack/events` on your `publicBaseUrl`. [Slack message events](https://docs.slack.dev/reference/events/message/)
2. In Twilio’s WhatsApp sender settings, point incoming messages to `/hooks/twilio/messages` on your `publicBaseUrl` with HTTP POST. Responders use **Reply** on the original WhatsApp message. For a sender that supports free-form messages within the customer service window, set `sessionOnly` to `true` and remove `contentSid`. [WhatsApp sandbox](https://www.twilio.com/docs/whatsapp/sandbox) · [WhatsApp reply context](https://www.twilio.com/en-us/changelog/whatsapp-inbound-messages-will-now-include-reply-context)
3. Ask MIA to contact someone about a blocker. The first authorized answer wins and is posted in the originating meeting’s chat. The incident closes once, while MIA stays in the meeting. The service retries a chat answer if MeetStream explicitly rate limits it. It retains ambiguous delivery results for inspection.

### Browser voice

The responder can select **Start voice briefing** from the link in a Slack, SMS, or WhatsApp message. The page reads the briefing aloud and shows the same join or answer controls. For blocker questions, supported browsers can fill the answer box with speech. The responder reviews the text and selects **Send answer** to relay it to the meeting. Browser voice needs no telephony account. The browser may use its own speech recognition service, and the text workflow is available with no microphone permission. [Web Speech API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API)

Phone and WhatsApp call prompts use Polly Joanna at 85% speed. The greeting starts with the keypad instruction, and the blocker briefing pauses before asking the question. [Twilio speech speed and pauses](https://www.twilio.com/docs/voice/twiml/say/text-speech)

Twilio trial voice requires a verified destination and the trial sender shown for that destination. Set `"twimlWebhook": true` on the `voice` recipient to use a TwiML URL for the greeting, keypad acknowledgment, and speech callback. The service binds each trial callback credential to its incident and action, and checks it against the Twilio call ID. The Twilio One Console WhatsApp trial requires one of Twilio’s supplied templates. A registered WhatsApp sender can use a custom handoff template. Vapi offers an inbound-only free US number. Slack’s Calls API can display calls made by an outside service. WhatsApp outbound voice requires a registered business sender with voice enabled and advance approval from the recipient. [Twilio trial voice](https://www.twilio.com/docs/usage/trials/try-out-voice) · [Twilio trial WhatsApp](https://www.twilio.com/docs/usage/trials/try-out-whatsapp) · [Vapi phone numbers](https://docs.vapi.ai/phone-calling) · [Slack Calls API](https://docs.slack.dev/apis/web-api/using-the-calls-api/) · [WhatsApp Business Calling](https://www.twilio.com/docs/voice/whatsapp-business-calling)

## Escalation policy

| Trigger | Cause |
| --- | --- |
| `explicit_human` | A participant asks MIA to bring a human into the meeting |
| `authority_limit` | An addressed request requires an approval or permission MIA lacks |
| `blocker_question` | A participant asks MIA to get a specific answer from a human |
| `time_limit` | The service detects that the configured number of seconds has elapsed since MIA joined |

Remove a trigger from `triggers` to disable it. To enable the elapsed-time trigger, add `"time_limit": "<recipient-name>"` and set `liveLimitSeconds` above zero. The elapsed-time trigger fires once per meeting, when there is no unresolved incident.

Set `stages` on a trigger to send in the order Slack, WhatsApp message, then voice call. Each stage names a `route` from `recipients` and sets its `waitSeconds`. The staged example waits 30 seconds after Slack, 30 after WhatsApp, and 60 after the call request. Each window starts when its dispatch finishes. A definitive rejection advances immediately. An uncertain send gets its full window and is never retried. An authorized reply or acknowledgment from any already-contacted stage cancels the remaining stages, including across service restarts. A carrier delivery receipt or call connection is recorded on the timeline. Acknowledgment by phone requires pressing **1** for a join request, and a blocker is resolved after the responder submits their answer.

The incident starts **pending**. Acknowledgment moves it to **accepted** and starts a separate handoff clock (`handoffSeconds`). Join confirmation moves it to **handed off** and queues bot removal. A blocker answer can be submitted directly from **pending**, and resolves the incident as **handed off** with an `answer` resolution while MIA remains in the meeting. The responder’s join confirmation is self-reported. An unanswered incident times out when the last stage’s window expires, or after `ackSeconds` for immediate routing. The `resume` fallback posts a timeout and re-enables MIA’s chat replies. The `leave` fallback posts a timeout and removes MIA.

Hosted MIA runs in action mode. The service sends all chat output and suppresses new assistant replies while an incident is pending or accepted, and during bot removal. [MIA custom functions and action mode](https://docs.meetstream.ai/guides/mia/mia-api-guide) · [MeetStream chat commands](https://docs.meetstream.ai/guides/features/chat-and-visuals) · [MeetStream examples](https://github.com/meetstream-ai/labs)

MeetStream hosts the agent. The local service manages routing, incident state, and delivery through HTTPS without a real-time audio bridge. `meetstream.apiKey` authenticates the service to MeetStream. `auth.toolToken` authenticates the agent to the handoff tools. `auth.adminToken` is reserved for the operator API. Twilio callbacks use Twilio request signatures and the call SID. Keep the responder link private because possession authorizes its actions until the deadline.

## Run a test call

1. Join a meeting with MIA and say, “Hey MIA, please ask a human to join. We need approval for the customer’s pricing exception.” Wait for the service to request a responder.
2. Repeat the same request. Check that the responder has received one notification.
3. Acknowledge, open the meeting, and select **I’m in the meeting** after admission. Check the meeting chat and participant list. The CLI shows `handed_off`, then meeting status `ended` when the bot has stopped.
4. Start another test meeting. Try “Hey MIA, please ask a human whether Finance approved the discount.” Submit the answer on the responder page, or speak it if the blocker route uses phone delivery. Check that it appears in chat.
5. Start one more test meeting and leave the notification unanswered. At the configured deadline, check for `timed_out` and the selected fallback.

`npm test` exercises the HTTP service and SQLite with simulated provider responses, including staged delivery, reply cancellation, retry, restart, phone callbacks, join confirmation, timeout, and blocker replies. The CLI test prints an example incident timeline in the test output.

A live Chrome run verified the timed Slack → WhatsApp → phone sequence and a spoken answer arriving in Google Meet chat. The run used a connected Slack account relay, Twilio’s trial template, and the authenticated MIA tool to open the incident.

## Handoff design references

- Matt Pocock’s `handoff` skill describes transferring context between agents. Its brief-writing guidance applies to the responder message here. Send the minimum context needed to act, provide links to the original material, and instruct MIA to omit credentials. [GitHub skill](https://github.com/mattpocock/skills/blob/main/skills/productivity/handoff/SKILL.md) · [Skills.sh adoption](https://www.skills.sh/mattpocock/skills/handoff)
- LangChain’s `langchain-build-agent` skill covers persisted pauses, human confirmation, and replay of side effects. In this project, SQLite stores incident identity and deadlines, the responder page records the human’s decision, and dispatch is deduplicated before calling the provider. [GitHub skill](https://github.com/langchain-ai/langchain-skills/blob/main/skills/langchain-build-agent/SKILL.md)

## Delivery and operation

Run one process per SQLite database on a persistent volume. Keep the same public origin and routing while meetings are active. Store `handoff.config.json` and the database privately. Responder links grant access to the incident and meeting link. Send them to the intended responders.

New incidents bind each delivery to its destination and authorized reply identity. If configuration changes before dispatch, the affected delivery fails rather than sending the incident to the new destination. Changing the designated responder applies to new incidents. On upgrade, the service uses the current routing for older active rows because those rows lack a stored binding. Browser answers are disabled for upgraded incidents that may already have shared a responder link in a Slack thread. Authorized Slack and WhatsApp replies still work.

The service records a separate outbound dispatch attempt for each selected channel before calling its provider. A repeated incident key returns the original incident, and requests arriving while another incident is open are associated with that incident. `sent` records provider acceptance. When a provider response is lost or a process stops mid-send, status stays `unknown`. MeetStream bot removal is retried until MeetStream confirms that the bot stopped.

Run `npm run ctl -- timeline <meeting-id>` to see when each stage was queued, what the provider reported, who responded by channel, which stages were cancelled, and whether MIA posted the answer or left the meeting. `npm run ctl -- status <meeting-id>` returns the same timeline as JSON alongside the incident state and provider IDs.

A local concurrency check with simulated providers handled 250 simultaneous escalation requests across 25 meetings and produced exactly 25 outbound pages. Provider throughput and latency depend on the deployed worker and the configured notification channels.
