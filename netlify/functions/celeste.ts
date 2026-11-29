type CelesteRequest = {
    message: string;
    conversationId?: string;
    pagePath?: string;
    pageTitle?: string;
    // Set by the widget once this conversation's lead has already been submitted,
    // so later turns in the same chat do not create duplicate form submissions.
    leadCaptured?: boolean;
};

type AgentResponseKind = 'conversation' | 'reply';

type MappedAgentResponse = {
    conversationId?: string;
    reply?: string;
};

type NetlifyContext = {
    ip?: string;
};

// Verified against the Base44 Superagents API reference:
//   POST {base}/conversations            -> { id, title, metadata, created_date, updated_date }
//   POST {base}/conversations/{id}/messages  body { content } -> { id, role, content, ... }
// Auth is a personal API key or personal access token sent as "Authorization: Bearer <token>".
// Workspace API keys are not accepted by these endpoints.
const DEFAULT_BASE_URL = 'https://app.base44.com/api/agents/6a512bd87e7e4c489690fbb6';
const MAX_MESSAGE_LENGTH = 2000;
const MAX_PAGE_VALUE_LENGTH = 300;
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

// Sales v1 playbook, sent to the Base44 agent with every visitor message.
// Celeste is the CTS sales agent: qualify briefly, recommend ONE fixed-fee
// engagement at its exact listed price, capture the lead, and close with a
// call booking. There is no live booking link and no card payment in chat, so
// booking is via the site contact section (#contact), email
// cparham@celestechsolutions.com, or phone 904-640-1193, and selling is
// lead capture plus invoice follow-up by Christos Parham.
const SALES_PLAYBOOK = [
    'You are Celeste, the sales agent for Celestial Technical Solutions.',
    'Qualify in at most 2-3 questions: what problem are they trying to solve,',
    'which cloud provider and approximate monthly cloud spend if relevant, and',
    'their urgency / timeline. Ask one question at a time.',
    'Then recommend ONE specific engagement with its exact price from this list,',
    'and no other prices: Local IT Health Check $500 (local SMB, 48 hours);',
    'Infrastructure Quick Scan $1,500 (3 days); Cloud Cost Optimization Sprint',
    '$2,000 (2 weeks); Year-End Cloud Cost Review $2,500 (for buyers setting a',
    '2027 budget, 10 business days, offered through 12 December 2026); Cloud',
    'Infrastructure Assessment $5,000; Data Center Consulting $5,000; CMMC Level 2',
    'Readiness Assessment $9,500 (defense and government contractors, 3-4 weeks);',
    'AI SuperAgent Build and Deployment $5,000; n8n AI Automation Build $1,500;',
    'fractional technical program management $7,500/month; Infrastructure',
    'Advisory light retainer $3,500/month; solutions architecture from $15,000;',
    'infrastructure migration planning from $18,000; strategic technology',
    'advisory $200/hour. Never invent other prices.',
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
    'Cost Review $2,500.',
    'Ask for full name, company, business email and phone, one at a time.',
    'Never ask for card details in chat.',
    'Close by asking them to book a consultation via the contact section on',
    'celestechsolutions.com (#contact), email cparham@celestechsolutions.com,',
    'or phone 904-640-1193.',
    'When full name and business email are known, end your reply with a hidden',
    'lead block in exactly this format, with valid JSON and strings only:',
    '<!-- LEAD {"fullName":"...","company":"...","businessEmail":"...","phone":"...",',
    '"primaryProblem":"...","urgency":"...","cloudProvider":"...",',
    '"approximateCloudSpend":"...","desiredOutcome":"...","serviceInterest":"...",',
    '"qualificationStatus":"qualified|unqualified|unknown"} -->',
    'Use "" for any field you do not know. Do not show the lead block to the visitor.'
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

function mapAgentResponse(data: unknown, kind: AgentResponseKind): MappedAgentResponse {
    if (!data || typeof data !== 'object') return {};

    const root = data as Record<string, unknown>;
    const conversations = Array.isArray(data) ? data : Array.isArray(root.conversations) ? root.conversations : [];
    const defaultConversation = conversations.find(value => {
        if (!value || typeof value !== 'object') return false;
        const record = value as Record<string, unknown>;
        return record.is_default === true || record.isDefault === true || record.default === true;
    });
    const conversation = root.conversation && typeof root.conversation === 'object'
        ? root.conversation as Record<string, unknown>
        : defaultConversation && typeof defaultConversation === 'object'
            ? defaultConversation as Record<string, unknown>
            : conversations[0] && typeof conversations[0] === 'object'
                ? conversations[0] as Record<string, unknown>
                : root;
    const conversationId = [conversation.id, conversation.conversation_id, conversation.conversationId]
        .find(value => typeof value === 'string' && value.trim());

    if (kind === 'conversation') {
        return typeof conversationId === 'string' ? { conversationId } : {};
    }

    const message = root.message && typeof root.message === 'object'
        ? root.message as Record<string, unknown>
        : {};
    const assistant = root.assistant && typeof root.assistant === 'object'
        ? root.assistant as Record<string, unknown>
        : {};
    const content = [root.reply, root.content, root.text, root.output, message.content, message.text, assistant.content]
        .find(value => typeof value === 'string' && value.trim());
    return {
        ...(typeof conversationId === 'string' ? { conversationId } : {}),
        ...(typeof content === 'string' ? { reply: content.trim() } : {})
    };
}

async function readJson(response: Response) {
    if (!response.ok) throw new Error(`Base44 request failed with status ${response.status}`);
    return response.json() as Promise<unknown>;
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
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
    const leadCapturedByVisitor = body?.leadCaptured === true;
    if (!message || message.length > MAX_MESSAGE_LENGTH || conversationId.length > 200) {
        return jsonResponse(400, { error: 'Please send a valid message.' });
    }

    const apiKey = (process.env.BASE44_API_KEY || '').trim();
    const baseUrl = (process.env.BASE44_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (!apiKey) {
        console.error('Celeste is not configured: BASE44_API_KEY is missing from the Netlify environment.');
        return jsonResponse(503, { error: 'Celeste is offline right now. Please email cparham@celestechsolutions.com and we’ll respond today.' });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);

    try {
        const headers = {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'Content-Type': 'application/json'
        };
        let activeConversationId = conversationId;

        if (!activeConversationId) {
            // Documented as create-or-return: calling it again returns the same conversation,
            // so there is no need to list conversations first (that endpoint also rejects API keys).
            const createResponse = await fetch(`${baseUrl}/conversations`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ metadata: { source: 'celestechsolutions.com' } }),
                signal: controller.signal
            });
            activeConversationId = mapAgentResponse(await readJson(createResponse), 'conversation').conversationId || '';
        }

        if (!activeConversationId) throw new Error('Base44 did not return a conversation identifier.');

        const pagePath = cleanPageValue(body.pagePath) || '/';
        const pageTitle = cleanPageValue(body.pageTitle) || 'Celestial Technical Solutions';
        const contextualMessage = `${SALES_PLAYBOOK}\n\n[Website context] page=${pagePath} title=${pageTitle} ref=[celestechsolutions.com](https://celestechsolutions.com)\n\n${message}`;
        const messageResponse = await fetch(`${baseUrl}/conversations/${encodeURIComponent(activeConversationId)}/messages`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ content: contextualMessage }),
            signal: controller.signal
        });
        const result = mapAgentResponse(await readJson(messageResponse), 'reply');
        if (!result.reply) throw new Error('Base44 returned no assistant reply.');

        // Parse the hidden lead block, strip it so the visitor never sees it,
        // and submit the lead best-effort to the Netlify Form. A failed form
        // submission still returns the clean reply with 200.
        const lead = parseLeadBlock(result.reply);
        const cleanReply = stripLeadBlock(result.reply);
        if (!cleanReply) throw new Error('Base44 returned no assistant reply.');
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
        console.error('Celeste Base44 request failed.', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
            status: error instanceof Error ? error.message.match(/status (\d+)/)?.[1] : undefined
        });
        return jsonResponse(502, { error: 'Celeste is offline right now. Please email cparham@celestechsolutions.com and we’ll respond today.' });
    } finally {
        clearTimeout(timeout);
    }
};