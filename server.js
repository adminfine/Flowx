import express from "express";
import cors from "cors";
import admin from "firebase-admin";

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "CHANGE_ME_ADMIN_SECRET";
const FEE_RATE = 0.03; // 3% seller withdrawal fee
const PTS_PER_USDT = 100;

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_FATAL_ERROR: Missing FIREBASE_SERVICE_ACCOUNT");
  process.exit(1);
}

const rawDbUrl = (process.env.FIREBASE_DB_URL || "").trim().replace(/\/+$/, "");
if (!rawDbUrl || rawDbUrl.split("://")[1]?.includes("/")) {
  console.error("FIREBASE_FATAL_ERROR: FIREBASE_DB_URL must be the root database URL");
  process.exit(1);
}

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: rawDbUrl
  });
}

const db = admin.database();

function requireAdmin(req, res, next) {
  const token = req.headers["x-admin-token"];
  if (!token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false, error: "Unauthorized admin token." });
  }
  next();
}

async function verifyFirebaseUser(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) return res.status(401).json({ ok: false, error: "Missing Firebase ID token." });
  try {
    req.user = await admin.auth().verifyIdToken(idToken);
    next();
  } catch {
    return res.status(401).json({ ok: false, error: "Invalid or expired token." });
  }
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "flowx-p2p" }));

// Transfer points: BetX (users/{uid}/balance) -> Flowx P2P (wallets/{uid}/availableBalance)
app.post("/api/wallet/transfer-to-p2p", verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const amount = Number(req.body?.amount || 0);
    if (!Number.isFinite(amount) || amount < 100) {
      return res.status(400).json({ ok: false, error: "Minimum transfer is 100 points." });
    }

    const userBalRef = db.ref(`users/${uid}/balance`);
    const p2pAvailRef = db.ref(`wallets/${uid}/availableBalance`);

    const deductTx = await userBalRef.transaction((cur) => {
      const bal = Number(cur || 0);
      if (bal < amount) return;
      return Number((bal - amount).toFixed(2));
    });
    if (!deductTx.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient BetX balance." });
    }

    const creditTx = await p2pAvailRef.transaction((cur) => Number(((Number(cur || 0)) + amount).toFixed(2)));
    if (!creditTx.committed) {
      await userBalRef.transaction((cur) => Number(((Number(cur || 0)) + amount).toFixed(2)));
      return res.status(500).json({ ok: false, error: "Transfer failed; balance restored." });
    }

    const txId = `trf_${Date.now()}`;
    await db.ref(`users/${uid}/transactions/${txId}`).set({
      id: txId,
      type: "Transfer to Flowx P2P",
      amount,
      status: "Completed",
      createdAt: Date.now()
    });

    return res.json({
      ok: true,
      txId,
      transferred: amount,
      betxBalance: deductTx.snapshot.val(),
      p2pBalance: creditTx.snapshot.val()
    });
  } catch (err) {
    console.error("Transfer error:", err);
    return res.status(500).json({ ok: false, error: "Server error during transfer." });
  }
});

// Seller posts offer & locks points in escrow
app.post("/api/p2p/offers", async (req, res) => {
  try {
    const sellerUid = String(req.body?.sellerUid || "").trim();
    const rail = req.body?.rail === "usdt" ? "usdt" : "inr";
    const points = Number(req.body?.points || 0);
    const destination = String(req.body?.destination || "").trim();

    if (!sellerUid || !destination || !Number.isFinite(points) || points < 100) {
      return res.status(400).json({ ok: false, error: "Invalid offer parameters." });
    }

    const walletRef = db.ref(`wallets/${sellerUid}`);
    const tx = await walletRef.transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      const avail = Number(cur.availableBalance || 0);
      if (avail < points) return;
      return {
        ...cur,
        availableBalance: Number((avail - points).toFixed(2)),
        lockedWithdrawalBalance: Number((Number(cur.lockedWithdrawalBalance || 0) + points).toFixed(2))
      };
    });

    if (!tx.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient available P2P balance." });
    }

    const isUsdt = rail === "usdt";
    const gross = isUsdt ? points / PTS_PER_USDT : points;
    const feeAmount = Number((gross * FEE_RATE).toFixed(isUsdt ? 4 : 2));
    const netPayout = Number((gross - feeAmount).toFixed(isUsdt ? 4 : 2));
    const offerId = `off_${Date.now()}`;

    await db.ref(`p2p_offers/${offerId}`).set({
      offerId,
      sellerUid,
      rail,
      points,
      payAmount: isUsdt ? gross.toFixed(4) : gross.toFixed(2),
      feeAmount,
      netPayout,
      destination,
      status: "open",
      createdAt: Date.now()
    });

    return res.json({ ok: true, offerId });
  } catch (err) {
    console.error("Offer error:", err);
    return res.status(500).json({ ok: false, error: "Failed to create offer." });
  }
});

// Buyer claims offer with proof (UTR / txHash)
app.post("/api/p2p/offers/:offerId/take", async (req, res) => {
  try {
    const offerId = req.params.offerId;
    const buyerUid = String(req.body?.buyerUid || "").trim();
    const proof = String(req.body?.proof || "").trim();
    if (!buyerUid || !proof) {
      return res.status(400).json({ ok: false, error: "Buyer UID and proof are required." });
    }

    const proofKey = proof.toLowerCase().replace(/[^a-z0-9]/g, "_");
    const proofSnap = await db.ref(`processed_proofs/${proofKey}`).get();
    if (proofSnap.exists()) {
      return res.status(409).json({ ok: false, error: "Proof already used." });
    }

    const offerRef = db.ref(`p2p_offers/${offerId}`);
    const offerTx = await offerRef.transaction((o) => {
      if (!o || o.status !== "open") return;
      return { ...o, status: "locked" };
    });
    if (!offerTx.committed) {
      return res.status(400).json({ ok: false, error: "Offer unavailable." });
    }

    const o = offerTx.snapshot.val();
    const orderId = `ord_${Date.now()}`;
    await db.ref(`p2p_orders/${orderId}`).set({
      orderId,
      offerId,
      sellerUid: o.sellerUid,
      buyerUid,
      rail: o.rail,
      points: o.points,
      payAmount: o.payAmount,
      feeAmount: o.feeAmount,
      netPayout: o.netPayout,
      destination: o.destination,
      proof,
      status: "pending_verification",
      createdAt: Date.now()
    });
    await db.ref(`processed_proofs/${proofKey}`).set(orderId);

    return res.json({ ok: true, orderId });
  } catch (err) {
    console.error("Take offer error:", err);
    return res.status(500).json({ ok: false, error: "Failed to claim offer." });
  }
});

// Admin approve / reject order
app.post("/api/admin/orders/:orderId/action", requireAdmin, async (req, res) => {
  try {
    const orderId = req.params.orderId;
    const action = req.body?.action;
    const orderRef = db.ref(`p2p_orders/${orderId}`);
    const snap = await orderRef.get();
    const order = snap.val();

    if (!order || order.status !== "pending_verification") {
      return res.status(400).json({ ok: false, error: "Order not pending." });
    }

    const sellerWalletRef = db.ref(`wallets/${order.sellerUid}`);

    if (action === "approve") {
      await sellerWalletRef.transaction((w) => {
        const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
        return {
          ...cur,
          lockedWithdrawalBalance: Math.max(0, Number((Number(cur.lockedWithdrawalBalance || 0) - Number(order.points || 0)).toFixed(2)))
        };
      });

      await db.ref(`wallets/${order.buyerUid}/availableBalance`).transaction((cur) =>
        Number((Number(cur || 0) + Number(order.points || 0)).toFixed(2))
      );

      const poolKey = order.rail === "usdt" ? "usdtPool" : "inrPool";
      await db.ref(`admin_fees/${poolKey}`).transaction((cur) =>
        Number((Number(cur || 0) + Number(order.feeAmount || 0)).toFixed(4))
      );

      await orderRef.update({ status: "approved", resolvedAt: Date.now() });
      await db.ref(`p2p_offers/${order.offerId}/status`).set("completed");
      return res.json({ ok: true });
    }

    if (action === "reject") {
      await sellerWalletRef.transaction((w) => {
        const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
        const pts = Number(order.points || 0);
        return {
          ...cur,
          availableBalance: Number((Number(cur.availableBalance || 0) + pts).toFixed(2)),
          lockedWithdrawalBalance: Math.max(0, Number((Number(cur.lockedWithdrawalBalance || 0) - pts).toFixed(2)))
        };
      });

      await orderRef.update({ status: "rejected", resolvedAt: Date.now() });
      await db.ref(`p2p_offers/${order.offerId}/status`).set("open");
      return res.json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: "Invalid action." });
  } catch (err) {
    console.error("Admin action error:", err);
    return res.status(500).json({ ok: false, error: "Action failed." });
  }
});

// Admin fee pool USDT payout / record
app.post("/api/admin/fees/withdraw-usdt", requireAdmin, async (req, res) => {
  try {
    const sourcePool = req.body?.sourcePool === "inrPool" ? "inrPool" : "usdtPool";
    const amount = Number(req.body?.amount || 0);
    const rate = Number(req.body?.usdtRateInr || 92.5);
    const buyerAddress = String(req.body?.buyerAddress || "").trim();
    const manualTxHash = req.body?.manualTxHash ? String(req.body.manualTxHash).trim() : null;

    if (!amount || amount <= 0 || !buyerAddress) {
      return res.status(400).json({ ok: false, error: "Amount and address are required." });
    }

    const poolRef = db.ref(`admin_fees/${sourcePool}`);
    const tx = await poolRef.transaction((cur) => {
      const bal = Number(cur || 0);
      if (bal < amount) return;
      return Number((bal - amount).toFixed(4));
    });
    if (!tx.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient pool balance." });
    }

    const usdtSent = sourcePool === "inrPool" ? Number((amount / rate).toFixed(4)) : Number(amount.toFixed(4));
    const payoutId = `pay_${Date.now()}`;
    await db.ref(`admin_fee_payouts/${payoutId}`).set({
      payoutId,
      sourcePool,
      amount,
      usdtSent,
      buyerAddress,
      txHash: manualTxHash || "MANUAL_PENDING",
      createdAt: Date.now()
    });

    return res.json({ ok: true, payoutId, usdtSent });
  } catch (err) {
    console.error("Fee payout error:", err);
    return res.status(500).json({ ok: false, error: "Fee withdrawal failed." });
  }
});

app.listen(PORT, () => console.log(`Flowx P2P server running on :${PORT}`));
