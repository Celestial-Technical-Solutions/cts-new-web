# Celeste chat widget setup

The floating chat widget on celestechsolutions.com posts to `/api/celeste`, a Netlify
function (`netlify/functions/celeste.ts`) that proxies to the Base44 Superagents API.
The API key stays server-side and is never exposed to the browser.

## 1. Set the environment variable

Netlify, Site configuration, Environment variables:

| Variable | Required | Value |
| --- | --- | --- |
| `BASE44_API_KEY` | Yes | Personal API key for a user with access to the Celeste agent. Copy it from the Celeste agent editor, Developer / API Docs panel. |
| `BASE44_BASE_URL` | No | Defaults to `https://app.base44.com/api/agents/6a512bd87e7e4c489690fbb6`. Set it only to point at a different agent. |

Workspace API keys are rejected by the Superagents API. Use a personal API key or a
personal access token with full access.

Redeploy after saving. Until the key is present the widget shows
"Celeste is offline right now" and the function logs
`Celeste is not configured: BASE44_API_KEY is missing`.

## 2. How the function talks to Base44

Verified against the Base44 Superagents API reference:

- `POST {base}/conversations` creates the conversation, or returns the existing one.
  Response: `{ id, title, metadata, created_date, updated_date }`.
- `POST {base}/conversations/{id}/messages` with body `{ "content": "..." }` returns
  `{ id, role, content, metadata, file_urls, tool_calls }`.
- Auth is `Authorization: Bearer <token>`.

Each visitor message is prefixed with a short website context line (page path and title)
so the agent knows which page the question came from.

## 3. Timeouts

The Base44 message endpoint keeps the request open while the agent works, which can take
longer than a Netlify synchronous function allows (10 seconds on most plans). If replies
time out, either keep the Celeste agent's instructions tight so turns stay short, or move
the function to a plan and runtime that allows a longer execution limit.

## 4. Limits in the function

- 20 messages per hour per IP address
- 2000 characters per message
- 60 second upstream abort

## 5. Sales v1

Celeste is the CTS sales agent, not just a chat assistant. On every turn the
function sends the Base44 agent a short sales playbook with the visitor
message: qualify in at most 2-3 questions (primary problem, cloud provider
and approximate monthly spend if relevant, urgency / timeline), recommend
ONE specific engagement at its exact listed price, ask for full name,
company, business email and phone one at a time, and close by booking a
consultation. Prices Celeste may quote: Local IT Health Check $500,
Infrastructure Quick Scan $1,500, Cloud Cost Optimization Sprint $2,000,
fractional technical program management $7,500/month, solutions architecture
from $15,000, infrastructure migration planning from $18,000. Celeste never
invents other prices and never asks for card details in chat.

When full name and business email are known, the agent ends its reply with
a hidden lead block, which the visitor never sees:

`<!-- LEAD {"fullName":"...","company":"...","businessEmail":"...","phone":"...","primaryProblem":"...","urgency":"...","cloudProvider":"...","approximateCloudSpend":"...","desiredOutcome":"...","serviceInterest":"...","qualificationStatus":"qualified|unqualified|unknown"} -->`

The function parses that block out of the Base44 reply, strips it, and
submits it server-side to the hidden Netlify Form `celeste-lead` in
`index.html` (POST urlencoded to `https://celestechsolutions.com/` with
`form-name=celeste-lead` and all fields above, plus
`conversationSummary` = visitor message + a short reply excerpt,
`assignedSpecialist` = Christos Parham, and `followUpConsent` = yes when
the visitor gave contact details in chat). The submission is best-effort
only: if it fails, the function still returns the clean reply with HTTP 200
and logs only that the lead submission failed, never PII or the API key.
Leads land in Netlify Forms, where Christos follows up.

A lead is submitted at most once per conversation. Once the visitor has given
a name and business email, the agent keeps ending later replies with the same
lead block, so the function remembers which conversations it has already
submitted and only strips the block on the turns after that. Two guards keep
it to one submission: a per-instance in-memory map with a 24 hour expiry, and
a `leadCaptured` flag the widget stores with the conversation and sends back
with each later message, which survives cold starts and other instances.
"New chat" starts a fresh conversation, so a new lead can be submitted then.
The first successful submission wins: details the visitor adds later (phone,
cloud spend) are not appended to the original lead.

Limits in v1: there is no live Calendly (do not link one) and no card
payments in chat. Booking is via the site contact section (#contact), email
cparham@celestechsolutions.com, or phone 904-640-1193, and selling is lead
capture plus invoice follow-up by Christos. The widget quick replies are
`Cloud Cost Optimization`, `Infrastructure Quick Scan ($1,500)`, and
`Book a consultation`, which sends a message asking how to book a call.
