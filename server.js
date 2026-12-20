const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 10000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL ||
  "https://flowx-fc0bf-default-rtdb.asia-southeast1.firebasedatabase.app";

function initFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    return admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: DATABASE_URL
    });
  }

  return admin.initializeApp({
    credential: admin.credential.applicationDefault(),
    databaseURL: DATABASE_URL
  });
}

initFirebaseAdmin();
const db = admin.database();

function requireAdminToken(req, res, next) {
  const token = String(req.headers["x-admin-token"] || "");
  if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false, error: "Unauthorized admin token" });
  }
  return next();
}

async function verifyFirebaseUser(req, res, next) {
  try {
    const authHeader = String(req.headers.authorization || "");
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ ok: false, error: "Missing Bearer token" });
    }
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    return next();
  } catch (err) {
    return res.status(401).json({ ok: false, error: "Invalid Firebase ID token" });
  }
}

function round2(n) {
  return Number(Number(n || 0).toFixed(2));
}

function round4(n) {
  return Number(Number(n || 0).toFixed(4));
}

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "flowx-betx-backend", ts: Date.now() });
});

// Transfer BetX Casino balance -> Flowx P2P availableBalance
app.post("/api/wallet/transfer-to-p2p", verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const amount = round2(req.body.amount);
    if (!Number.isFinite(amount) || amount < 100) {
      return res.status(400).json({ ok: false, error: "Minimum transfer is 100 points" });
    }

    const userBalRef = db.ref(`users/${uid}/balance`);
    const txRes = await userBalRef.transaction((cur) => {
      const current = Number(cur || 0);
      if (current < amount) return; // abort
      return round2(current - amount);
    });

    if (!txRes.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient BetX balance" });
    }

    const walletRef = db.ref(`wallets/${uid}`);
    await walletRef.transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      return Object.assign({}, cur, {
        availableBalance: round2(Number(cur.availableBalance || 0) + amount),
        lockedWithdrawalBalance: round2(Number(cur.lockedWithdrawalBalance || 0)),
        updatedAt: Date.now()
      });
    });

    const txId = `trf_${Date.now()}`;
    await db.ref(`users/${uid}/transactions/${txId}`).set({
      id: txId,
      uid,
      type: "Transfer to P2P",
      amount,
      ref: "Flowx P2P Bridge (0% fee)",
      status: "Completed",
      createdAt: Date.now()
    });

    return res.json({
      ok: true,
      uid,
      transferred: amount,
      betxBalance: round2(txRes.snapshot.val() || 0)
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Seller locks P2P points in escrow & publishes an offer
app.post("/api/p2p/offers", async (req, res) => {
  try {
    const sellerUid = String(req.body.sellerUid || "").trim();
    const rail = req.body.rail === "usdt" ? "usdt" : "inr";
    const points = round2(req.body.points);
    const destination = String(req.body.destination || "").trim();

    if (!sellerUid || !Number.isFinite(points) || points < 100 || destination.length < 4) {
      return res.status(400).json({ ok: false, error: "Invalid offer parameters" });
    }

    const walletRef = db.ref(`wallets/${sellerUid}`);
    const txRes = await walletRef.transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      const avail = Number(cur.availableBalance || 0);
      if (avail < points) return;
      return Object.assign({}, cur, {
        availableBalance: round2(avail - points),
        lockedWithdrawalBalance: round2(Number(cur.lockedWithdrawalBalance || 0) + points),
        updatedAt: Date.now()
      });
    });

    if (!txRes.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient P2P available balance" });
    }

    const gross = rail === "usdt" ? round4(points / 100) : round2(points);
    const feeAmount = rail === "usdt" ? round4(gross * 0.03) : round2(gross * 0.03);
    const netAmount = rail === "usdt" ? round4(gross - feeAmount) : round2(gross - feeAmount);

    const offerId = `off_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const offer = {
      offerId,
      sellerUid,
      rail,
      points,
      payAmount: netAmount,
      grossAmount: gross,
      feeAmount,
      destination,
      status: "open",
      createdAt: Date.now()
    };

    await db.ref(`p2p_offers/${offerId}`).set(offer);
    return res.json({ ok: true, offerId, offer });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Buyer takes an open offer & submits UTR / txHash proof
app.post("/api/p2p/offers/:offerId/take", async (req, res) => {
  try {
    const offerId = String(req.params.offerId || "").trim();
    const buyerUid = String(req.body.buyerUid || "").trim();
    const proof = String(req.body.proof || "").trim();

    if (!offerId || !buyerUid || proof.length < 6) {
      return res.status(400).json({ ok: false, error: "buyerUid and valid proof are required" });
    }

    const offerSnap = await db.ref(`p2p_offers/${offerId}`).once("value");
    const offer = offerSnap.val();
    if (!offer || offer.status !== "open") {
      return res.status(400).json({ ok: false, error: "Offer is no longer open" });
    }

    const proofKey = proof.replace(/[^A-Za-z0-9_-]/g, "_");
    const proofRef = db.ref(`processed_proofs/${proofKey}`);
    const proofTx = await proofRef.transaction((existing) => existing || { offerId, buyerUid, createdAt: Date.now() });
    if (!proofTx.committed) {
      return res.status(409).json({ ok: false, error: "Duplicate proof already submitted" });
    }

    await db.ref(`p2p_offers/${offerId}`).update({ status: "locked", buyerUid, lockedAt: Date.now() });

    const orderId = `ord_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const order = {
      orderId,
      offerId,
      sellerUid: offer.sellerUid,
      buyerUid,
      rail: offer.rail,
      points: offer.points,
      payAmount: offer.payAmount,
      feeAmount: offer.feeAmount,
      proof,
      status: "pending_verification",
      createdAt: Date.now()
    };

    await db.ref(`p2p_orders/${orderId}`).set(order);
    return res.json({ ok: true, orderId, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin: adjust casino balance (and optionally P2P wallet) via Admin SDK
app.post("/api/admin/wallet/adjust", requireAdminToken, async (req, res) => {
  try {
    const uid = String(req.body.uid || "").trim();
    const delta = Number(req.body.delta || 0);
    const note = String(req.body.note || "Admin adjustment").trim();
    const syncP2p = req.body.syncP2p !== false;

    if (!uid || !Number.isFinite(delta) || delta === 0) {
      return res.status(400).json({ ok: false, error: "Invalid uid or delta" });
    }

    const userBalRef = db.ref(`users/${uid}/balance`);
    const txRes = await userBalRef.transaction((cur) => {
      const next = round2(Number(cur || 0) + delta);
      return next < 0 ? cur : next;
    });

    if (!txRes.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient balance for deduction" });
    }

    if (syncP2p) {
      await db.ref(`wallets/${uid}/availableBalance`).transaction((cur) => {
        const next = round2(Number(cur || 0) + delta);
        return next < 0 ? cur : next;
      });
    }

    const txId = `adm_${Date.now()}`;
    await db.ref(`users/${uid}/transactions/${txId}`).set({
      id: txId,
      uid,
      type: delta > 0 ? "Admin Credit" : "Admin Debit",
      username: uid,
      amount: Math.abs(delta),
      ref: note,
      status: "Completed",
      createdAt: Date.now()
    });

    return res.json({ ok: true, uid, balance: round2(txRes.snapshot.val() || 0) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin: approve or reject P2P order, settle escrow, credit 3% fee pool
app.post("/api/admin/orders/:orderId/action", requireAdminToken, async (req, res) => {
  try {
    const orderId = String(req.params.orderId || "").trim();
    const action = req.body.action === "approve" ? "approve" : req.body.action === "reject" ? "reject" : "";
    if (!action) {
      return res.status(400).json({ ok: false, error: "action must be approve or reject" });
    }

    const orderRef = db.ref(`p2p_orders/${orderId}`);
    const snap = await orderRef.once("value");
    const order = snap.val();
    if (!order || order.status !== "pending_verification") {
      return res.status(400).json({ ok: false, error: "Order not pending verification" });
    }

    const pts = round2(order.points);
    const sellerRef = db.ref(`wallets/${order.sellerUid}`);

    await sellerRef.transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      const locked = Math.max(0, round2(Number(cur.lockedWithdrawalBalance || 0) - pts));
      const avail = action === "reject" ? round2(Number(cur.availableBalance || 0) + pts) : round2(Number(cur.availableBalance || 0));
      return Object.assign({}, cur, { availableBalance: avail, lockedWithdrawalBalance: locked, updatedAt: Date.now() });
    });

    if (action === "approve") {
      await db.ref(`wallets/${order.buyerUid}/availableBalance`).transaction((cur) => {
        return round2(Number(cur || 0) + pts);
      });

      const poolKey = order.rail === "usdt" ? "usdtPool" : "inrPool";
      const feeAdd = order.rail === "usdt" ? round4(order.feeAmount) : round2(order.feeAmount);
      await db.ref(`admin_fees/${poolKey}`).transaction((cur) => {
        return order.rail === "usdt" ? round4(Number(cur || 0) + feeAdd) : round2(Number(cur || 0) + feeAdd);
      });

      await db.ref(`p2p_offers/${order.offerId}/status`).set("completed");
      await orderRef.update({ status: "approved", resolvedAt: Date.now() });
    } else {
      await db.ref(`p2p_offers/${order.offerId}/status`).set("open");
      await orderRef.update({ status: "rejected", resolvedAt: Date.now() });
    }

    return res.json({ ok: true, orderId, status: action === "approve" ? "approved" : "rejected" });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin: record / deduct fee pool payout
app.post("/api/admin/fees/withdraw-usdt", requireAdminToken, async (req, res) => {
  try {
    const sourcePool = req.body.sourcePool === "usdtPool" ? "usdtPool" : "inrPool";
    const amount = Number(req.body.amount || 0);
    const usdtRateInr = Number(req.body.usdtRateInr || 92.5);
    const buyerAddress = String(req.body.buyerAddress || "").trim();
    const manualTxHash = req.body.manualTxHash ? String(req.body.manualTxHash).trim() : null;

    if (!Number.isFinite(amount) || amount <= 0 || buyerAddress.length < 4) {
      return res.status(400).json({ ok: false, error: "Invalid payout parameters" });
    }

    const poolRef = db.ref(`admin_fees/${sourcePool}`);
    const txRes = await poolRef.transaction((cur) => {
      const current = Number(cur || 0);
      if (current < amount) return;
      return sourcePool === "usdtPool" ? round4(current - amount) : round2(current - amount);
    });

    if (!txRes.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient fee pool balance" });
    }

    const usdtSent = sourcePool === "usdtPool" ? round4(amount) : round4(amount / usdtRateInr);
    const payoutId = `pay_${Date.now()}`;
    const record = {
      payoutId,
      sourcePool,
      amount,
      usdtRateInr,
      usdtSent,
      buyerAddress,
      txHash: manualTxHash,
      createdAt: Date.now()
    };

    await db.ref(`admin_fee_payouts/${payoutId}`).set(record);
    return res.json({ ok: true, payoutId, usdtSent, record });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Flowx/BetX server listening on port ${PORT}`);
});
