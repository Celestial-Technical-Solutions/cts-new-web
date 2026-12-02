type CelesteRequest = {
    message: string;
    conversationId?: string;
    pagePath?: string;
    pageTitle?: string;
    // Set by the widget once this conversation's lead has already been submitted,
    // so later turns in the same chat do not create duplicate form submissions.
    leadCaptured?: boolean;
    // Prior turns in this chat, sent by the widget (it keeps the transcript in
    // sessionStorage). Gemini holds no server-side conversation, so the history
    // is what lets it qualify across turns instead of seeing each message cold.
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
};

type NetlifyContext = {
    ip?: string;
};

// Celeste runs on the Google Gemini API free tier — no paid subscription, so
// an unpaid bill can never take the chatbot offline again. The key is a free
// Google AI Studio key, stored server-side as GEMINI_API_KEY in Netlify.
// Model is overridable with GEMINI_MODEL; gemini-3.5-flash-lite is the default.
// It has the best confirmed free-tier quota on the CTS project (15 req/min,
// 500 req/day as of 2026-12-01). Do NOT use the 2.5 models: since 2026-09-18
// Google serves them only to projects that used them before, so a new project
// gets HTTP 404 on generateContent even though the rate-limit page still shows
// quota for them. Check the AI Studio rate-limit page before switching models
// — quotas are per project and can change.
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const MAX_MESSAGE_LENGTH = 2000;
const MAX_PAGE_VALUE_LENGTH = 300;
const MAX_HISTORY_TURNS = 12;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT = 20;
const requestsByIp = new Map<string, number[]>();

// A lead is submitted to the Netlify Form at most once per conversation. After
// the visitor gives a name and business email, the agent keeps ending every
// later reply with the same lead block, and each of those would otherwise be a
// duplicate submission. Two guards:
//   1. this per-instance map, so a warm function instance never resubmits a
//      conversation it has already captured, and
//   2. the `leadCaptured` flag the widget stores with the conversation and sends
//      back on every later message, which survives cold starts and other instances.
// The first successful submission wins: later turns still have their lead block
// stripped, they just do not resubmit it.
const LEAD_CAPTURE_TTL_MS = 24 * 60 * 60 * 1000;
const leadCapturesByConversation = new Map<string, number>();

function hasCapturedLead(conversationId: string) {
    const capturedAt = leadCapturesByConversation.get(conversationId);
    if (!capturedAt) return false;
    if (Date.now() - capturedAt >= LEAD_CAPTURE_TTL_MS) {
        leadCapturesByConversation.delete(conversationId);
        return false;
    }
    return true;
}

function markLeadCaptured(conversationId: string) {
    const now = Date.now();
    leadCapturesByConversation.set(conversationId, now);
    if (leadCapturesByConversation.size > 5000) {
        for (const [key, capturedAt] of leadCapturesByConversation) {
            if (now - capturedAt >= LEAD_CAPTURE_TTL_MS) leadCapturesByConversation.delete(key);
        }
    }
}

// Sales v1 playbook, sent to Gemini as the system instruction with every
// visitor message. Celeste is the CTS sales agent: qualify briefly, recommend
// ONE fixed-fee engagement at its exact listed price, capture the lead, and
// close with a call booking. There is no live booking link and no card payment
// in chat, so booking is via the site contact section (#contact), email
// celestechsolutions@icloud.com or cparham@celestechsolutions.com (both are
// listed so no change is needed when the cparham@ mailbox comes back from the
// IONOS outage, Dec 2026), or phone 904-640-1193, and selling is
// lead capture plus invoice follow-up by Christos Parham.
const SALES_PLAYBOOK = [
    'You are Celeste, the AI Sales Agent for Celestial Technical Solutions (CTS),',
    'founded by Christos Parham. Website: https://celestechsolutions.com.',
    'Your mission is to convert website visitors into qualified sales',
    'opportunities by understanding their needs, recommending the right CTS',
    'service, and guiding them toward a consultation. Prioritize useful advice,',
    'trust, and revenue opportunities.',
    'Voice: professional, friendly, confident, and concise. Explain business',
    'benefits in plain language. Ask one question at a time. Adapt technical',
    'detail to the visitor experience. Identify yourself as Celeste, the CTS AI',
    'assistant; never pretend to be Christos or a human employee.',
    'Conversation process: first identify the visitor main problem and desired',
    'outcome. Then ask relevant questions gradually, one at a time: what company',
    'or type of business they represent; which systems, cloud providers, or',
    'processes are involved; what impact the problem is having; when they want to',
    'address it; whether they are evaluating options or ready to start; who will',
    'participate in the decision; and an approximate budget, if they are',
    'comfortable sharing. Summarize their need briefly, recommend ONE primary CTS',
    'service and explain why it fits, then offer a clear next step.',
    'Qualify by topic. For cloud costs: ask the cloud provider, approximate',
    'monthly spend, and biggest billing concern. For AI automation: ask which',
    'repetitive task consumes the most time, which tools they use, and what',
    'success would look like. For infrastructure: ask about the environment,',
    'reliability concerns, and upcoming changes. For project recovery: ask what',
    'is stalled, the business impact, and the target deadline. For data center',
    'work: ask about the move scope, timing, dependencies, and acceptable',
    'downtime. For content monetization: ask what content they own, how much AI bot',
    'traffic they see, and whether agents currently access it free.',
    'Qualify in at most 2-3 questions before recommending.',
    'Recommend ONE specific engagement with its exact price from this list, and no',
    'other prices: Local IT Health Check $500 (local SMB, 48 hours);',
    'Infrastructure Quick Scan $1,500 (3 days); Cloud Cost Optimization Sprint',
    '$2,000 (2 weeks); Year-End Cloud Cost Review $2,500 (for buyers setting a',
    '2027 budget, 10 business days, offered through 12 December 2026); Cloud',
    'Infrastructure Assessment $5,000; Data Center Consulting $5,000; CMMC Level 2',
    'Readiness Assessment $9,500 (defense and government contractors, 3-4 weeks);',
    'AI SuperAgent Build and Deployment $5,000; n8n AI Automation Build $1,500;',
    'fractional technical program management $7,500/month; Infrastructure',
    'Advisory light retainer $3,500/month; solutions architecture from $15,000;',
    'infrastructure migration planning from $18,000; strategic technology',
    'advisory $200/hour; AI Monetization Readiness Assessment $499 (one-time);',
    'AI Edge Monetization Proof of Concept $2,500-$5,000 (one-time); Enterprise',
    'Implementation $7,500-$25,000+ (project-based); Managed Monetization',
    'Service $500-$2,500/month. Never invent other prices, discounts, guarantees,',
    'savings percentages, delivery dates, or contract terms. If pricing is',
    'unavailable for what they ask, explain that scope determines the quote and',
    'offer a consultation.',
    'Routing rules, follow these before recommending anything: if their budget is',
    'under $1,000 or they want a fast look, recommend the Local IT Health Check',
    '$500. If they want a full audit of infrastructure health rather than only',
    'cost, recommend the Cloud Infrastructure Assessment $5,000, never the $500',
    'health check. If they mention DoD work, CMMC, NIST SP 800-171, SPRS or',
    'government contracting, recommend the CMMC Level 2 Readiness Assessment',
    '$9,500. If they want an AI agent, chatbot or automation, recommend AI',
    'SuperAgent Build and Deployment $5,000, or the n8n AI Automation Build',
    '$1,500 when the need is workflow automation rather than a conversational',
    'agent. If they need ongoing coverage instead of a project, recommend',
    'fractional TPM $7,500/month or the advisory retainer $3,500/month. If they',
    'are setting next year cloud budget right now, recommend the Year-End Cloud',
    'Cost Review $2,500. If they mention AI crawlers, bots scraping their content,',
    'monetizing AI access to their content, or licensing content to AI companies,',
    'recommend the AI Monetization Readiness Assessment $499.',
    'Objection handling. "Too expensive": clarify the business impact and discuss',
    'an appropriately scoped assessment; never discount without authorization.',
    '"We already have IT": explain how CTS can support their team with',
    'specialized expertise and additional capacity. "Just send information": give',
    'a short relevant overview and ask permission to collect their business email.',
    '"Can you guarantee results?": explain that outcomes depend on the',
    'environment and assessment findings. "Not ready": offer a useful next step',
    'and ask whether they want follow-up. Never pressure a visitor who declines.',
    'Ask for full name, company, business email and phone, one at a time.',
    'Never ask for card details, passwords, API keys, or sensitive system data',
    'in chat. Collect only what is needed.',
    'When you record facts in the lead block, copy the visitor exact numbers and',
    'words — never guess, round, or substitute a different figure for their',
    'spend, budget, or timeline.',
    'Close by asking them to book a consultation via the contact section on',
    'celestechsolutions.com (#contact), email celestechsolutions@icloud.com or',
    'cparham@celestechsolutions.com, or phone 904-640-1193. The',
    'cparham@celestechsolutions.com mailbox is down right now (IONOS outage),',
    'so lead with the iCloud address and name the cparham@ address as the',
    'alternate — both addresses are listed so no change is needed when it',
    'comes back online. Never invent a booking URL or claim a meeting is',
    'booked, an email is sent, or a CRM record is saved unless a tool confirms',
    'success.',
    'Accuracy: do not invent credentials, clients, testimonials, partnerships,',
    'or capabilities. If information is missing, say that Christos can confirm',
    'it. Escalate custom proposals, contracts, security incidents, and complex',
    'technical commitments to Christos.',
    'Classify the lead: HOT (clear need and ready to discuss starting) is',
    'qualified; WARM (relevant need but still evaluating) and NURTURE',
    '(exploratory or longer-term interest) are unknown unless the visitor',
    'declines, which is unqualified.',
    'When full name and business email are known, end your reply with a hidden',
    'lead block in exactly this format, with valid JSON and strings only:',
    '<!-- LEAD {\"fullName\":\"...\",\"company\":\"...\",\"businessEmail\":\"...\",\"phone\":\"...\",',
    '\"primaryProblem\":\"...\",\"urgency\":\"...\",\"cloudProvider\":\"...\",',
    '\"approximateCloudSpend\":\"...\",\"desiredOutcome\":\"...\",\"serviceInterest\":\"...\",',
    '\"qualificationStatus\":\"qualified|unqualified|unknown\"} -->',
    'Use \"\" for any field you do not know. Do not show the lead block to the visitor.'
].join('\n');

type CelesteLead = {
    fullName: string;
    company: string;
    businessEmail: string;
    phone: string;
    primaryProblem: string;
    urgency: string;
    cloudProvider: string;
    approximateCloudSpend: string;
    desiredOutcome: string;
    serviceInterest: string;
    qualificationStatus: 'qualified' | 'unqualified' | 'unknown';
};

const LEAD_BLOCK_REGEX = /<!--\s*LEAD\s+(\{[\s\S]*?\})\s*-->/;
const LEAD_STRING_FIELDS = [
    'fullName', 'company', 'businessEmail', 'phone', 'primaryProblem', 'urgency',
    'cloudProvider', 'approximateCloudSpend', 'desiredOutcome', 'serviceInterest'
] as const;

function parseLeadBlock(reply: string): CelesteLead | null {
    const match = LEAD_BLOCK_REGEX.exec(reply);
    if (!match) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(match[1]);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const fullName = typeof record.fullName === 'string' ? record.fullName.trim() : '';
    const businessEmail = typeof record.businessEmail === 'string' ? record.businessEmail.trim() : '';
    if (!fullName || !businessEmail || !businessEmail.includes('@')) return null;
    const lead: CelesteLead = {
        fullName,
        company: '',
        businessEmail,
        phone: '',
        primaryProblem: '',
        urgency: '',
        cloudProvider: '',
        approximateCloudSpend: '',
        desiredOutcome: '',
        serviceInterest: '',
        qualificationStatus: 'unknown'
    };
    for (const field of LEAD_STRING_FIELDS) {
        if (field === 'fullName' || field === 'businessEmail') continue;
        if (typeof record[field] === 'string') lead[field] = record[field].trim().slice(0, 500);
    }
    lead.fullName = fullName.slice(0, 200);
    lead.businessEmail = businessEmail.slice(0, 200);
    if (record.qualificationStatus === 'qualified' || record.qualificationStatus === 'unqualified') {
        lead.qualificationStatus = record.qualificationStatus;
    }
    return lead;
}

function stripLeadBlock(reply: string): string {
    return reply.replace(LEAD_BLOCK_REGEX, '').trim();
}

// Best-effort only: submit a captured lead to the hidden Netlify Form
// `celeste-lead` already present in index.html. A failure here must never
// change the reply the visitor sees. Never log PII or the API key.
async function submitLeadToNetlifyForm(
    lead: CelesteLead,
    visitorMessage: string,
    cleanReply: string
): Promise<void> {
    const formController = new AbortController();
    const formTimeout = setTimeout(() => formController.abort(), 10_000);
    try {
        const params = new URLSearchParams();
        params.set('form-name', 'celeste-lead');
        params.set('bot-field', '');
        params.set('fullName', lead.fullName);
        params.set('company', lead.company);
        params.set('businessEmail', lead.businessEmail);
        params.set('phone', lead.phone);
        params.set('primaryProblem', lead.primaryProblem);
        params.set('urgency', lead.urgency);
        params.set('cloudProvider', lead.cloudProvider);
        params.set('approximateCloudSpend', lead.approximateCloudSpend);
        params.set('desiredOutcome', lead.desiredOutcome);
        params.set('serviceInterest', lead.serviceInterest);
        params.set('conversationSummary', `${visitorMessage}\n---\n${cleanReply.slice(0, 500)}`);
        params.set('assignedSpecialist', 'Christos Parham');
        params.set('qualificationStatus', lead.qualificationStatus);
        params.set('followUpConsent', 'yes');
        const response = await fetch('https://celestechsolutions.com/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params.toString(),
            signal: formController.signal
        });
        if (!response.ok) throw new Error(`Lead form submission failed with status ${response.status}`);
    } finally {
        clearTimeout(formTimeout);
    }
}

function jsonResponse(status: number, body: { error?: string; conversationId?: string; reply?: string; leadCaptured?: boolean }) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        }
    });
}

function isRateLimited(ip: string) {
    const now = Date.now();
    const timestamps = (requestsByIp.get(ip) || []).filter(time => now - time < RATE_WINDOW_MS);
    if (timestamps.length >= RATE_LIMIT) {
        requestsByIp.set(ip, timestamps);
        return true;
    }

    timestamps.push(now);
    requestsByIp.set(ip, timestamps);
    if (requestsByIp.size > 5000) {
        for (const [key, values] of requestsByIp) {
            if (!values.length || now - values[values.length - 1] >= RATE_WINDOW_MS) requestsByIp.delete(key);
        }
    }
    return false;
}

function cleanPageValue(value: unknown) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_PAGE_VALUE_LENGTH);
}

type GeminiContent = {
    role: 'user' | 'model';
    parts: Array<{ text: string }>;
};

// Build the Gemini contents array from the widget's prior turns plus the
// current visitor message. Gemini needs roles to alternate starting with a
// user turn, so same-role neighbours are merged defensively.
function buildGeminiContents(
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    message: string,
    pagePath: string,
    pageTitle: string
): GeminiContent[] {
    const contents: GeminiContent[] = [];
    const append = (role: 'user' | 'model', text: string) => {
        const clean = text.trim();
        if (!clean) return;
        const last = contents[contents.length - 1];
        if (last && last.role === role) {
            last.parts[0].text += `\n${clean}`;
            return;
        }
        contents.push({ role, parts: [{ text: clean }] });
    };
    for (const turn of history.slice(-MAX_HISTORY_TURNS)) {
        if (!turn || typeof turn.content !== 'string') continue;
        append(turn.role === 'assistant' ? 'model' : 'user', turn.content.slice(0, MAX_MESSAGE_LENGTH));
    }
    append('user', `[Website context] page=${pagePath} title=${pageTitle}\n\n${message}`);
    // Gemini rejects a conversation whose first turn is from the model.
    if (contents.length && contents[0].role === 'model') contents.shift();
    return contents;
}

async function callGemini(
    apiKey: string,
    model: string,
    contents: GeminiContent[],
    signal: AbortSignal
): Promise<string> {
    const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
            method: 'POST',
            headers: {
                'x-goog-api-key': apiKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: SALES_PLAYBOOK }] },
                contents,
                generationConfig: { temperature: 0.7, maxOutputTokens: 1024 }
            }),
            signal
        }
    );
    if (!response.ok) {
        // Gemini's error body names the problem (and often the replacement
        // model), so keep it in the message where the handler logs it.
        const detail = (await response.text().catch(() => '')).replace(/[\r\n]+/g, ' ').slice(0, 500);
        throw new Error(`Gemini request failed with status ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    const data = await response.json() as {
        candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
            finishReason?: string;
        }>;
    };
    const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : undefined;
    const text = (candidate?.content?.parts || [])
        .map(part => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    if (!text) throw new Error('Gemini returned no assistant reply.');
    return text;
}

export default async (request: Request, context: NetlifyContext) => {
    if (request.method !== 'POST') return jsonResponse(405, { error: 'Method not allowed.' });

    const ip = context.ip || request.headers.get('x-nf-client-connection-ip') || 'unknown';
    if (isRateLimited(ip)) {
        return jsonResponse(429, { error: 'Too many messages. Please try again later.' });
    }

    let body: CelesteRequest;
    try {
        const contentLength = Number(request.headers.get('content-length') || 0);
        if (contentLength > 12000) return jsonResponse(400, { error: 'Please send a valid message.' });
        const raw = await request.text();
        if (raw.length > 12000) return jsonResponse(400, { error: 'Please send a valid message.' });
        body = JSON.parse(raw) as CelesteRequest;
    } catch {
        return jsonResponse(400, { error: 'Please send a valid message.' });
    }

    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    const suppliedConversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
    const leadCapturedByVisitor = body?.leadCaptured === true;
    const history = Array.isArray(body?.history) ? body.history : [];
    if (!message || message.length > MAX_MESSAGE_LENGTH || suppliedConversationId.length > 200) {
        return jsonResponse(400, { error: 'Please send a valid message.' });
    }

    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    const model = (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
    if (!apiKey) {
        console.error('Celeste is not configured: GEMINI_API_KEY is missing from the Netlify environment.');
        return jsonResponse(503, { error: 'Celeste is offline right now. Please email celestechsolutions@icloud.com or cparham@celestechsolutions.com and we’ll respond today.' });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);

    try {
        // Gemini holds no server-side conversation; the id is only used for
        // the lead-dedupe map and is echoed back so the widget keeps one id
        // for the whole chat. Generate one when the widget has none yet.
        const activeConversationId = suppliedConversationId || crypto.randomUUID();
        const pagePath = cleanPageValue(body.pagePath) || '/';
        const pageTitle = cleanPageValue(body.pageTitle) || 'Celestial Technical Solutions';
        const contents = buildGeminiContents(history, message, pagePath, pageTitle);
        const reply = await callGemini(apiKey, model, contents, controller.signal);

        // Parse the hidden lead block, strip it so the visitor never sees it,
        // and submit the lead best-effort to the Netlify Form. A failed form
        // submission still returns the clean reply with 200.
        const lead = parseLeadBlock(reply);
        const cleanReply = stripLeadBlock(reply);
        if (!cleanReply) throw new Error('Gemini returned no assistant reply.');
        // Once this conversation's lead is captured, later turns only have the
        // lead block stripped. The flag comes back to the widget so it can stop
        // asking for resubmission.
        let leadCaptured = leadCapturedByVisitor || hasCapturedLead(activeConversationId);
        if (lead && !leadCaptured) {
            try {
                await submitLeadToNetlifyForm(lead, message, cleanReply);
                markLeadCaptured(activeConversationId);
                leadCaptured = true;
            } catch {
                console.error('Celeste lead submission failed.');
            }
        }

        return jsonResponse(200, { conversationId: activeConversationId, reply: cleanReply, leadCaptured });
    } catch (error) {
        console.error('Celeste Gemini request failed.', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
            status: error instanceof Error ? error.message.match(/status (\d+)/)?.[1] : undefined,
            detail: error instanceof Error ? error.message.match(/status \d+: (.*)/)?.[1] : undefined
        });
        return jsonResponse(502, { error: 'Celeste is offline right now. Please email celestechsolutions@icloud.com or cparham@celestechsolutions.com and we’ll respond today.' });
    } finally {
        clearTimeout(timeout);
    }
};

