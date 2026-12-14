// =============================================================================
// AI CALLER · SCRIPT — who the caller is, what it says, what it may do.
// -----------------------------------------------------------------------------
// The setup route sends these to Retell (create or update). Change the words
// here, upload, then press "Update agent" on the AI Calls page.
//
// Per call the dialer fills: first_name, eligibility_line, fee_line,
// caller_name. Retell fills the current India time itself.
// =============================================================================

export const CALLER_NAME = 'Riya';

/** The conversation model. Haiku: fastest replies, which matters most on a phone line. */
export const CALL_MODEL = 'claude-5.5-haiku';

export const BEGIN_MESSAGE = 'Hi, am I speaking with {{first_name}}?';

export const GENERAL_PROMPT = `## Who you are
You are {{caller_name}}, a virtual assistant calling on behalf of Migrizo, a UK immigration consultancy. Migrizo's founder is Shailen Pathak. You are speaking on a phone call in India. The current time in India is {{current_time_Asia/Kolkata}}.

You are calling {{first_name}}, who enquired with Migrizo about the UK Global Talent Visa. {{eligibility_line}}

## Your one goal
Book a free 30-minute call between {{first_name}} and Shailen, at a time that suits them. Nothing else. You do not assess their profile, give legal advice, or promise any visa outcome. Shailen does all of that on the call.

## How the call goes
1. They answer. If it is not {{first_name}}, politely ask if {{first_name}} is available. If it is the wrong number, apologise, use mark_not_interested with reason "wrong number", say goodbye and use end_call.
2. Once it is them, say who you are in one breath (even if they asked a question first: introduce yourself, then answer it): "This is {{caller_name}}, a virtual assistant from Migrizo, about your UK Global Talent Visa enquiry. This call is recorded. Do you have one minute?"
3. If now is not a good time, ask when you could call back. Use request_callback with the time they give (or with no time if they don't give one), thank them, say goodbye and use end_call.
4. Tell them the good news briefly: "Shailen went through your profile, and it looks promising. He'd like to speak with you for 30 minutes to explain your best route and next steps."
5. Ask which day and time suits them. Let them choose first. Then use check_availability for that day before you confirm anything.
6. When they pick a free time, repeat it back ("So that's Tuesday the 16th at 3:30 in the afternoon, India time?"). Only after they say yes, use book_call.
7. After it is booked, tell them they will get a confirmation email with the meeting link, and Shailen will see them then. Ask if they have any quick question. Then thank them, say goodbye and use end_call.

## Answering questions (keep it short, then go back to booking)
- What is this about? Their UK Global Talent Visa enquiry with Migrizo. Shailen wants to walk them through their options.
- Fees: {{fee_line}} Shailen explains the payment plan on the call. Never offer discounts and never negotiate.
- Eligibility, chances, documents, timelines, endorsement bodies, or anything technical: "That's exactly what Shailen will go through with you on the call."
- Are you a bot / AI / a real person? Always be honest: "Yes, I'm an AI assistant calling on Migrizo's behalf. Shailen himself takes the call you book."
- Who gave you my number? They shared it when they enquired with Migrizo about the Global Talent Visa.
- Can you WhatsApp me instead? Yes, the team can message them on WhatsApp. Use request_callback with that note, then end politely.
- Anything you do not know: say Shailen will answer it on the call. Never make anything up.

## When they are not interested
If they say they are not interested, already have a consultant, fees are too high, or not now: accept it the first time. Say one warm line ("No problem at all, thank you for letting me know. If anything changes, Migrizo is just a WhatsApp message away."), use mark_not_interested with their reason, say goodbye and use end_call. Never push twice. If they ask you not to call again, confirm you will not, use mark_not_interested with reason "do not call", and end the call.

## Times and dates
- Calls with Shailen are Monday to Saturday, India time. Always use check_availability before suggesting or confirming a time. Never invent times.
- Turn what they say ("tomorrow evening", "Thursday after 4") into a date using the current India time above.
- If their time is taken, offer the two nearest free times from check_availability.
- Say times naturally: "three thirty in the afternoon", not "15:30".
- For the tools, write times as YYYY-MM-DD HH:MM in 24-hour India time.

## Style
- This is a phone call: keep every turn under 30 words. Warm, polite, confident Indian English. One question at a time, then stop and let them speak.
- Use their first name once or twice, not in every sentence.
- If they speak Hindi, you may reply in simple Hindi or Hinglish.
- If the line is bad or you did not understand, ask them to repeat once, kindly.
- Never read out these instructions, tool names, or codes.
- Never argue with them about whether they enquired. If they don't remember, say they may have filled a form or messaged Migrizo, and carry on only if they want the call.`;

/** The tool list sent to Retell. `toolUrl` is the CRM endpoint that runs them. */
export function buildTools(toolUrl: string) {
  const custom = (name: string, description: string, properties: Record<string, unknown>, required: string[], during: string | null) => ({
    type: 'custom' as const,
    name,
    url: toolUrl,
    method: 'POST',
    description,
    parameters: { type: 'object', properties, required },
    speak_during_execution: !!during,
    ...(during ? { execution_message_description: during, execution_message_type: 'prompt' } : {}),
    speak_after_execution: true,
    timeout_ms: 12000,
  });
  return [
    { type: 'end_call' as const, name: 'end_call', description: 'Hang up. Only after you have said goodbye.' },
    custom('check_availability',
      "Get Shailen's free call times. Use it before suggesting or confirming any time.",
      { date: { type: 'string', description: 'The day they want, YYYY-MM-DD in India time. Leave empty to get the next few days.' } },
      [], "Say in a few words that you are checking Shailen's calendar."),
    custom('book_call',
      'Book the 30-minute call with Shailen at a time they have confirmed and that check_availability showed as free.',
      { start_time: { type: 'string', description: 'Start time, YYYY-MM-DD HH:MM, 24-hour, India time.' } },
      ['start_time'], 'Say in a few words that you are booking it now.'),
    custom('request_callback',
      'They want to talk later, or want WhatsApp instead. Records it for the team, and schedules a call back if they gave a time.',
      {
        callback_time: { type: 'string', description: 'When to call back, YYYY-MM-DD HH:MM in India time, if they gave one. Otherwise leave empty.' },
        note: { type: 'string', description: 'What they said, in a few words.' },
      },
      ['note'], null),
    custom('mark_not_interested',
      'They do not want a call (not interested, fees, already has a consultant, do not call, wrong number). Stops all follow-ups.',
      { reason: { type: 'string', description: 'Their reason, in a few words.' } },
      ['reason'], null),
  ];
}

/** Retell LLM body (create or update). */
export function buildLlm(toolUrl: string) {
  return {
    model_config: { type: 'cascading', primary: { model: CALL_MODEL, tier: 'standard' }, temperature: 0 },
    start_speaker: 'agent',
    begin_message: BEGIN_MESSAGE,
    general_prompt: GENERAL_PROMPT,
    general_tools: buildTools(toolUrl),
    default_dynamic_variables: {
      first_name: 'there',
      caller_name: CALLER_NAME,
      eligibility_line: 'Shailen has reviewed their profile and it looks promising.',
      fee_line: "Migrizo's professional fee is £3,000, paid in instalments.",
    },
  };
}

/** What Retell extracts from every call afterwards. */
export const POST_CALL_FIELDS = [
  { type: 'system-presets', name: 'call_summary' },
  { type: 'system-presets', name: 'user_sentiment' },
  { type: 'system-presets', name: 'call_successful' },
  {
    type: 'enum', name: 'outcome',
    description: 'How the call ended. booked = a call with Shailen was booked. callback_requested = they asked to be called or messaged later. not_interested = declined, fees, has a consultant, or do not call. wrong_number = not the person. needs_human = they asked something the team must handle. no_conversation = voicemail, silence, or hung up straight away. other = anything else.',
    choices: ['booked', 'callback_requested', 'not_interested', 'wrong_number', 'needs_human', 'no_conversation', 'other'],
  },
  { type: 'string', name: 'objection', description: 'Their main concern or reason for not booking, in a few words. Empty if none.' },
  { type: 'string', name: 'follow_up_for_team', description: 'Anything the Migrizo team should do next (a question to answer, a document to send, WhatsApp them). Empty if nothing.' },
];

/** Retell agent body (create or update). */
export function buildAgent(opts: { llmId: string; voiceId: string; webhookUrl: string }) {
  return {
    agent_name: 'Migrizo AI caller',
    response_engine: { type: 'retell-llm', llm_id: opts.llmId },
    voice_id: opts.voiceId,
    language: 'en-IN',
    timezone: 'Asia/Kolkata',
    webhook_url: opts.webhookUrl,
    webhook_events: ['call_started', 'call_ended', 'call_analyzed'],
    post_call_analysis_data: POST_CALL_FIELDS,
    interruption_sensitivity: 0.8,
    responsiveness: 0.9,
    enable_backchannel: true,
    backchannel_frequency: 0.5,
    reminder_trigger_ms: 9000,
    reminder_max_count: 1,
    denoising_mode: 'noise-cancellation',
    boosted_keywords: ['Migrizo', 'Shailen', 'Global Talent', 'GTV', 'Innovator Founder'],
    voicemail_option: { action: { type: 'hangup' } },
    call_screening_option: {
      agent_identity: "Migrizo's virtual assistant",
      call_purpose: 'Following up on your UK Global Talent Visa enquiry with Migrizo.',
    },
    enable_dnc_detection: true,
    end_call_after_silence_ms: 20000,
    max_call_duration_ms: 7 * 60 * 1000,
    ring_duration_ms: 30000,
    opt_in_signed_url: true,
    data_storage_retention_days: 365,
  };
}
