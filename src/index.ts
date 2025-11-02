import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onObjectFinalized } from "firebase-functions/v2/storage";
import vision from "@google-cloud/vision";
import { db, admin } from "./firebase";
import { chatLLM } from "./ai/llm";
import {
  SYSTEM_PATIENT,
  SYSTEM_DOCTOR,
  appointmentSummaryPrompt,
  soapFromNotesPrompt,
} from "./ai/prompts";
import {
  assertAuthed,
  rateLimit,
  assertDoctorOrAdmin,
  assertAppointmentOwnedByDoctor,
} from "./guards";

import sgMail from "@sendgrid/mail";
import { dailyEvalPrompt, SYSTEM_HEALTH_COACH } from "./ai/prompts";

type DailyMeasure = {
  date: string;
  pressure?: string;
  sugar?: string;
  sugarPost?: string;
  cholesterol?: string;
  spo2?: string;
  exerciseTime?: string;
  temperature?: string;
  weight?: string;
  height?: string;
  waterIntake?: string;
  systolic?: number;
  diastolic?: number;
  sugarMgDl?: number;
  sugarPostMgDl?: number;
  cholesterolTotal?: number;
  spo2Pct?: number;
  exerciseMins?: number;
  temperatureC?: number;
  weightKg?: number;
  heightCm?: number;
  waterIntakeL?: number;
};
// ---------- Patient chat (Care Copilot)
export const careChat = onCall(
  { region: "asia-south1", secrets: ["OPENAI_API_KEY", "GROQ_API_KEY"] },
  async (req) => {
    const uid = assertAuthed(req);
    await rateLimit(uid, "carechat");

    const { message } = (req.data || {}) as { message?: string };
    if (!message?.trim())
      throw new HttpsError("invalid-argument", "message required");

    // Pull a tiny profile snippet (optional)
    let profile: any = {};
    try {
      const snap = await db.collection("users").doc(uid).get();
      profile = snap.exists ? snap.data() : {};
    } catch {
      /* ignore */
    }

    const reply = await chatLLM(process.env.OPENAI_API_KEY, [
      { role: "system", content: SYSTEM_PATIENT },
      {
        role: "user",
        content: `User profile summary: ${JSON.stringify({
          bloodGroup: profile?.bloodGroup ?? undefined,
          allergies: profile?.allergies ?? undefined,
        })}`,
      },
      { role: "user", content: message },
      {
        role: "assistant",
        content:
          "Reminder: I am not a substitute for professional care. If symptoms are severe or worsening, seek urgent help.",
      },
    ]);

    await db.collection("ai_logs").add({
      uid,
      type: "carechat",
      ts: admin.firestore.FieldValue.serverTimestamp(),
      inputChars: message.length,
    });

    return { reply };
  }
);

// ---------- Doctor: Summarize appointment
// -------- Doctor: Summarize appointment (safe, no composite index required)
export const summarizeAppointment = onCall(
  { region: "asia-south1", secrets: ["OPENAI_API_KEY", "GROQ_API_KEY"] },
  async (req) => {
    const uid = assertAuthed(req);
    await rateLimit(uid, "summarize");

    const { appointmentId } = (req.data || {}) as { appointmentId?: string };
    if (!appointmentId?.trim()) {
      throw new HttpsError("invalid-argument", "appointmentId required");
    }

    try {
      const appSnap = await db.collection("appointments").doc(appointmentId).get();
      if (!appSnap.exists) {
        throw new HttpsError("not-found", "Appointment not found");
      }

      const a = appSnap.data() as any;

      // Load patient (best effort)
      let patient: any = {};
      try {
        const patientSnap = await db.collection("users").doc(a.patientId).get();
        patient = patientSnap.exists ? (patientSnap.data() as any) : {};
      } catch (e) {
        console.warn("summarizeAppointment: patient fetch failed:", (e as any)?.message || e);
      }

      // Load recent records (safe: no composite index needed)
      // 1) fetch by ownerId (no orderBy)
      // 2) sort in memory by createdAt desc
      let recentRecords: string[] = [];
      try {
        const recsSnap = await db
          .collection("records")
          .where("ownerId", "==", a.patientId)
          .limit(30) // read up to 30 and then sort/slice
          .get();

        const rows = recsSnap.docs
          .map((d) => {
            const data = d.data() as any;
            const createdAt = (data?.createdAt?.toMillis?.() ??
              data?.createdAt ??
              0) as number;
            const fileName = (data?.fileName as string) || undefined;
            const text = (data?.extractedText as string | undefined) || undefined;
            return { createdAt, fileName, text };
          })
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          .slice(0, 5);

        recentRecords = rows.map(
          (r) => r.fileName ?? (r.text ? r.text.slice(0, 120) : "")
        );
      } catch (e) {
        // If this fails (e.g. missing index or any other issue), do not crash
        console.warn("summarizeAppointment: records fetch failed:", (e as any)?.message || e);
        recentRecords = [];
      }

      const prompt = appointmentSummaryPrompt({
        patientName: patient?.fullName || a.patientId,
        reason: a.reason,
        allergies: patient?.allergies,
        meds: patient?.medications,
        recentRecords,
      });

      const summary = await chatLLM(process.env.OPENAI_API_KEY, [
        { role: "system", content: SYSTEM_DOCTOR },
        { role: "user", content: prompt },
      ]);

      // best-effort analytics (don't crash if it fails)
      try {
        await db.collection("ai_logs").add({
          uid,
          type: "summarize",
          ts: admin.firestore.FieldValue.serverTimestamp(),
          appointmentId,
          inputChars: (prompt || "").length,
        });
      } catch (e) {
        console.warn("summarizeAppointment: ai_logs failed:", (e as any)?.message || e);
      }

      return { summary };
    } catch (e: any) {
      // Ensure the client NEVER sees INTERNAL due to uncaught errors
      console.error("summarizeAppointment failed:", e?.message || e);
      // If it's already an HttpsError, rethrow it; otherwise wrap as 'failed-precondition'
      if (e?.code && typeof e.code === "string") {
        throw e;
      }
      throw new HttpsError(
        "failed-precondition",
        // Friendly message but still concise
        "Could not summarize this appointment at the moment. Please try again."
      );
    }
  }
);


// ---------- Doctor: SOAP from free-text notes
export const soapFromNotes = onCall(
  { region: "asia-south1", secrets: ["OPENAI_API_KEY", "GROQ_API_KEY"] },
  async (req) => {
    const uid = assertAuthed(req);
    await rateLimit(uid, "soap");
    await assertDoctorOrAdmin(uid);

    const { freeText, appointmentId } = (req.data || {}) as {
      freeText?: string;
      appointmentId?: string;
    };
    if (!freeText?.trim())
      throw new HttpsError("invalid-argument", "freeText required");

    if (appointmentId) {
      await assertAppointmentOwnedByDoctor(appointmentId, uid);
    }

    const soap = await chatLLM(process.env.OPENAI_API_KEY, [
      { role: "system", content: SYSTEM_DOCTOR },
      { role: "user", content: soapFromNotesPrompt(freeText) },
    ]);

    return { soap };
  }
);

// ---------- OCR Trigger (Vision API)
const vClient = new vision.ImageAnnotatorClient();

export const onRecordUpload = onObjectFinalized(
  { region: "asia-south1" },
  async (event) => {
    const obj = event.data;
    const path = obj.name || "";
    if (!path.startsWith("records/")) return;

    const ct = obj.contentType || "";
    if (!(ct.startsWith("image/") || ct === "application/pdf")) return;

    const [det] = await vClient.textDetection(`gs://${obj.bucket}/${path}`);
    const text = det.fullTextAnnotation?.text || "";

    await db
      .collection("records")
      .doc(encodeURIComponent(path))
      .set(
        {
          storagePath: path,
          extractedText: text,
          extractedAt: admin.firestore.FieldValue.serverTimestamp(),
          // Optional: ownerId if you encode in path (e.g. records/{ownerId}/...)
          // ownerId: parseOwnerFromPath(path),
        },
        { merge: true }
      );
  }
);

function toNum(v: any): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^\d.\-]/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

function parseBP(raw?: string): { systolic?: number; diastolic?: number } {
  if (!raw) return {};
  const m = raw.match(/(\d{2,3})\D+(\d{2,3})/);
  if (!m) return {};
  return { systolic: toNum(m[1]), diastolic: toNum(m[2]) };
}

function normalize(rec: DailyMeasure): DailyMeasure {
  const { systolic, diastolic } =
    rec.systolic && rec.diastolic ? { systolic: rec.systolic, diastolic: rec.diastolic } : parseBP(rec.pressure);
  return {
    ...rec,
    systolic,
    diastolic,
    sugarMgDl: rec.sugarMgDl ?? toNum(rec.sugar),
    sugarPostMgDl: rec.sugarPostMgDl ?? toNum(rec.sugarPost),
    cholesterolTotal: rec.cholesterolTotal ?? toNum(rec.cholesterol),
    spo2Pct: rec.spo2Pct ?? toNum(rec.spo2),
    exerciseMins: rec.exerciseMins ?? toNum(rec.exerciseTime),
    temperatureC: rec.temperatureC ?? toNum(rec.temperature),
    weightKg: rec.weightKg ?? toNum(rec.weight),
    heightCm: rec.heightCm ?? toNum(rec.height),
    waterIntakeL: rec.waterIntakeL ?? toNum(rec.waterIntake),
  };
}

type Risk = "Good" | "OK" | "Bad" | "Emergency" | "Unknown";

function riskFromLatest(latest: DailyMeasure): Risk {
  const s = latest.systolic;
  const d = latest.diastolic;
  const spo2 = latest.spo2Pct;
  const temp = latest.temperatureC;
  const sugar = latest.sugarMgDl;

  // "Emergency" if any hard red flag
  if ((s && s > 180) || (d && d > 120) || (spo2 && spo2 < 90) || (temp && temp >= 39.0)) {
    return "Emergency";
  }

  // "Bad" examples (hypertension stage 1+, fasting sugar >= 126)
  if ((s && s >= 130) || (d && d >= 80) || (sugar && sugar >= 126)) {
    return "Bad";
  }

  // "OK" ranges
  if (s != null || d != null || spo2 != null || temp != null || sugar != null) {
    return "OK";
  }
  return "Unknown";
}

async function maybeSendEmergencyEmail(args: {
  uid: string;
  patient: any;
  latest: DailyMeasure;
  advice: string;
  risk: Risk;
  projectId?: string;
}) {
  const { uid, patient, latest, advice, risk } = args;
  if (!(risk === "Emergency" || risk === "Bad")) return { notified: false };

  const email = patient?.emergencyContactEmail as string | undefined;
  const name = patient?.emergencyContactName as string | undefined;

  if (!email) return { notified: false };

  // Avoid duplicate alerts same day
  const key = `${uid}_${latest.date || new Date().toISOString().slice(0,10)}`;
  const logRef = db.collection("alerts").doc(key);
  const logSnap = await logRef.get();
  if (logSnap.exists) return { notified: false };

  const FROM = process.env.ALERT_FROM_EMAIL;
  const SG = process.env.SENDGRID_API_KEY;

  if (!FROM || !SG) {
    console.warn("Missing SENDGRID_API_KEY or ALERT_FROM_EMAIL; skipping email.");
    return { notified: false };
  }

  sgMail.setApiKey(SG);

  const patientName = patient?.fullName || "(patient)";
  const subject = `Heads-up: ${patientName} has concerning health readings`;
  const body = [
    `Hello ${name || ""},`,
    ``,
    `This is an automated heads-up from SmartCare Connect.`,
    `Today's readings for ${patientName} indicate ${risk.toUpperCase()} risk.`,
    ``,
    `Latest Entry (date: ${latest.date}):`,
    `• BP: ${latest.systolic ?? "-"} / ${latest.diastolic ?? "-"} mmHg`,
    `• SpO₂: ${latest.spo2Pct ?? "-"} %`,
    `• Temp: ${latest.temperatureC ?? "-"} °C`,
    `• Fasting Sugar: ${latest.sugarMgDl ?? "-"} mg/dL`,
    ``,
    `Brief guidance:`,
    advice,
    ``,
    `If symptoms worsen or you are concerned, seek urgent medical care.`,
    ``,
    `— SmartCare Connect`,
  ].join("\n");

  await sgMail.send({
    to: email,
    from: FROM,
    subject,
    text: body,
  });

  await logRef.set({
    uid,
    risk,
    date: latest.date || admin.firestore.FieldValue.serverTimestamp(),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  return { notified: true };
}

export const evaluateDailyAndAlert = onCall(
  {
    region: "asia-south1",
    secrets: ["OPENAI_API_KEY", "GROQ_API_KEY", "SENDGRID_API_KEY", "ALERT_FROM_EMAIL"],
    timeoutSeconds: 60,
  },
  async (req) => {
    const uid = assertAuthed(req);
    await rateLimit(uid, "daily_eval");

    const { date } = (req.data || {}) as { date?: string };

    // fetch profile (needs emergency contact fields)
    const profSnap = await db.collection("users").doc(uid).get();
    const profile = profSnap.exists ? profSnap.data() : {};

    // fetch latest measure (by date or newest)
    let latestDoc: FirebaseFirestore.DocumentSnapshot | null = null;
    if (date) {
      latestDoc = await db.collection("users").doc(uid).collection("dailyMeasures").doc(date).get();
    } else {
      const snap = await db
        .collection("users")
        .doc(uid)
        .collection("dailyMeasures")
        .orderBy("date", "desc")
        .limit(1)
        .get();
      latestDoc = snap.docs[0] ?? null;
    }
    if (!latestDoc || !latestDoc.exists) {
      throw new HttpsError("not-found", "No daily measure found.");
    }
    const latestRaw = latestDoc.data() as DailyMeasure;
    const latest = normalize(latestRaw);

    // recent for context (last 7)
    const recentSnap = await db
      .collection("users")
      .doc(uid)
      .collection("dailyMeasures")
      .orderBy("date", "desc")
      .limit(7)
      .get();
    const recent = recentSnap.docs
      .map((d) => normalize(d.data() as DailyMeasure))
      .filter((d) => d.date !== latest.date);

    // AI advice
    const prompt = dailyEvalPrompt({ profile, latest, recent });
    const advice = await chatLLM(process.env.OPENAI_API_KEY, [
      { role: "system", content: SYSTEM_HEALTH_COACH },
      { role: "user", content: prompt },
    ]);

    const risk = riskFromLatest(latest);

    const { notified } = await maybeSendEmergencyEmail({
      uid,
      patient: profile,
      latest,
      advice,
      risk,
      projectId: process.env.GCLOUD_PROJECT,
    });

    await db.collection("ai_logs").add({
      uid,
      type: "daily_eval",
      ts: admin.firestore.FieldValue.serverTimestamp(),
      risk,
      inputDate: latest.date,
      notified,
    });

    return { advice, risk, notified };
  }
);