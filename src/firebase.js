// Talks to the taxi Firebase project.
//
// Writes go ONLY through the existing Cloud Functions callables
// (getCalculatedRoute, adminCreateTrip, adminCancelTrip), the same ones the
// admin panel uses: SYSTEM_MAP rule "only the server changes a trip status".
// The Admin SDK is used for two things only: minting a sign-in token for the
// bot account, and reading a trip's status.

import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";
import { getFirestore } from "firebase-admin/firestore";

export function createFirebase(cfg, { fetchImpl = fetch } = {}) {
  const app = initializeApp(
    {
      credential: cert(JSON.parse(cfg.firebaseServiceAccountJson)),
      projectId: cfg.firebaseProjectId,
      databaseURL: cfg.firebaseDatabaseUrl,
    },
    "taxi-bridge",
  );
  const auth = getAuth(app);
  const rtdb = getDatabase(app);
  const fs = getFirestore(app);

  let cached = null; // { idToken, expiresAt }

  async function getIdToken() {
    if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) return cached.idToken;
    // The claim role=admin is what the callables check (request.auth.token.role).
    const customToken = await auth.createCustomToken(cfg.botUid, {
      role: "admin",
      ai_caller: true,
    });
    const res = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(cfg.firebaseWebApiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: customToken, returnSecureToken: true }),
      },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.idToken) {
      throw new Error(`Bot sign-in failed (${res.status}): ${body?.error?.message ?? "unknown"}`);
    }
    cached = {
      idToken: body.idToken,
      expiresAt: Date.now() + Number(body.expiresIn ?? 3600) * 1000,
    };
    return cached.idToken;
  }

  async function callFunction(name, data) {
    const idToken = await getIdToken();
    const res = await fetchImpl(`${cfg.functionsBaseUrl}/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ data }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      const err = new Error(body?.error?.message ?? `${name} failed with HTTP ${res.status}`);
      err.code = body?.error?.status ?? "internal";
      err.details = body?.error?.details;
      throw err;
    }
    return body.result;
  }

  async function readTrip(tripId) {
    const snap = await rtdb.ref(`trips/${tripId}`).once("value");
    if (snap.exists()) return { live: true, trip: snap.val() };
    // Completed / canceled trips are purged from RTDB and kept in Firestore.
    const doc = await fs.collection("archived_trips").doc(tripId).get();
    if (doc.exists) return { live: false, trip: doc.data() };
    return null;
  }

  async function findLiveTripsByPhone(phoneE164) {
    const snap = await rtdb
      .ref("trips")
      .orderByChild("client_phone_e164")
      .equalTo(phoneE164)
      .once("value");
    const out = [];
    snap.forEach((child) => {
      out.push({ tripId: child.key, trip: child.val() });
    });
    return out;
  }

  return { callFunction, readTrip, findLiveTripsByPhone };
}
