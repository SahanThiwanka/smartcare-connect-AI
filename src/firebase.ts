// functions/src/firebase.ts
import * as admin from "firebase-admin";

// Initialize once
if (admin.apps.length === 0) {
  admin.initializeApp();
}

export { admin };
export const db = admin.firestore();
