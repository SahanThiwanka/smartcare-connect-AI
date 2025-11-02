import { HttpsError } from "firebase-functions/v2/https";
import { db } from "./firebase";

export function assertAuthed(req: any): string {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required.");
  return uid;
}

export async function getUserRole(
  uid: string
): Promise<"patient" | "doctor" | "admin" | "unknown"> {
  const snap = await db.collection("users").doc(uid).get();
  const role = snap.exists ? (snap.data()?.role as string) : "unknown";
  if (role === "patient" || role === "doctor" || role === "admin") return role;
  return "unknown";
}

export async function assertDoctorOrAdmin(uid: string) {
  const role = await getUserRole(uid);
  if (!(role === "doctor" || role === "admin")) {
    throw new HttpsError("permission-denied", "Doctor or admin required.");
  }
  return role;
}

export async function assertAppointmentOwnedByDoctor(
  appointmentId: string,
  uid: string
) {
  const snap = await db.collection("appointments").doc(appointmentId).get();
  if (!snap.exists) throw new HttpsError("not-found", "Appointment not found");
  const a = snap.data()!;
  if (a.doctorId !== uid) {
    const role = await getUserRole(uid);
    if (role !== "admin") {
      throw new HttpsError("permission-denied", "Not your appointment.");
    }
  }
  return a;
}

// Simple per-action cool-down (5s)
export async function rateLimit(uid: string, action: string) {
  const ref = db.collection("rate_limits").doc(`${uid}_${action}`);
  const snap = await ref.get();
  const now = Date.now();
  const last = snap.exists ? (snap.data()!.last as number) : 0;
  if (now - last < 5000) {
    throw new HttpsError(
      "resource-exhausted",
      "Too many requests. Please wait a moment."
    );
  }
  await ref.set({ last: now }, { merge: true });
}
