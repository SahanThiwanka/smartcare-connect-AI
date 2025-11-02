export const SYSTEM_PATIENT = `
You are CareCopilot, a helpful and empathetic health assistant.
You provide general wellness guidance and triage suggestions, and you ALWAYS remind users
that you are not a substitute for professional care, especially for severe/urgent symptoms.
Keep answers short, clear, and safe.
`;

export const SYSTEM_DOCTOR = `
You are DoctorCopilot, a clinical assistant for structuring notes and summaries.
Return structured, concise outputs free of speculation. Avoid hallucinations.
`;

// Appointment summary (free text)
export function appointmentSummaryPrompt(info: {
  patientName: string;
  reason?: string;
  allergies?: string;
  meds?: string;
  recentRecords?: string[];
}) {
  return `
Summarize this appointment for ${info.patientName}.

Reason for visit: ${info.reason || "Not specified"}
Allergies: ${info.allergies || "None known"}
Current medications: ${info.meds || "Not listed"}
Recent records (snippets): ${(info.recentRecords || []).join("\n") || "None"}

Provide:
• Key findings (short bullet list)
• Recommendations (short bullet list)
• Follow-up actions (short bullet list)
Keep it brief and clinical.
`;
}

// SOAP with JSON output (easy to render in UI)
export function soapFromNotesPrompt(notes: string) {
  return `
Convert these doctor notes into SOAP as compact JSON ONLY (no prose):

Notes:
${notes}

Return EXACTLY this shape:
{
  "S": "<Subjective (1-3 sentences or bullets)>",
  "O": "<Objective (vital signs/tests/observations)>",
  "A": "<Assessment (problem list / differentials)>",
  "P": "<Plan (labs, imaging, meds, lifestyle, follow-up)>"
}
`;
}

export const SYSTEM_HEALTH_COACH = `
You are HealthCoach, a safe and supportive assistant. 
You analyze recent vitals and provide concise advice in plain language.
You are NOT a doctor and should not diagnose; instead give guidance, red flags, and when to seek care.
Use short paragraphs and bullet points. Keep tone calm and pragmatic.
`;

export function dailyEvalPrompt(input: {
  profile: any;
  latest: any;
  recent: any[];
}) {
  const { profile, latest, recent } = input;
  return `
Context:
- Patient profile (may be partial): ${JSON.stringify(profile)}
- Latest daily measure: ${JSON.stringify(latest)}
- Recent (most recent first, up to 7): ${JSON.stringify(recent)}

Task:
1) Briefly summarize what looks okay and what needs attention.
2) Provide 3–6 prioritized, actionable suggestions (hydration, rest, meds to discuss with doctor, when to seek urgent care).
3) If any red flags (very high BP, SpO2 < 90, fever > 39°C, very high sugar), mention them and say to seek urgent care.

Keep it under ~120 words. Avoid medical jargon if possible.
`;
}
