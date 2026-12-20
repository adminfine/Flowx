import express from "express";
import cors from "cors";
import admin from "firebase-admin";
import { ethers } from "ethers";

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 10000;
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "").trim();
const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL ||
  "https://flowx-fc0bf-default-rtdb.asia-southeast1.firebasedatabase.app";

const BSC_RPC_URL = process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org/";
const USDT_BEP20_CONTRACT = (
  process.env.USDT_BEP20_CONTRACT || "0x55d398326f99059fF775485246999027B3197955"
).toLowerCase();
const TREASURY_BEP20_ADDRESS = (process.env.TREASURY_BEP20_ADDRESS || "").toLowerCase();
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)").toLowerCase();

function initFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
    const serviceAccount = JSON.parse(raw);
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

function round2(n) {
  return Number(Number(n || 0).toFixed(2));
}

function round4(n) {
  return Number(Number(n || 0).toFixed(4));
}

function requireAdminToken(req, res, next) {
  const token = String(req.headers["x-admin-token"] || "").trim();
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
    req.user = await admin.auth().verifyIdToken(match[1]);
    return next();
  } catch {
    return res.status(401).json({ ok: false, error: "Invalid Firebase ID token" });
  }
}

async function resolveUserUid(rawUid, rawUsername) {
  const direct = String(rawUid || "").trim();
  if (direct) return direct;

  const target = String(rawUsername || "").toLowerCase().trim();
  if (!target) return "";

  const snap = await db.ref("users").once("value");
  const usersObj = snap.val() || {};
  const exactKey = Object.keys(usersObj).find((k) => {
    const u = usersObj[k] || {};
    return (
      k.toLowerCase() === target ||
      String(u.email || "").toLowerCase() === target ||
      String(u.username || "").toLowerCase() === target
    );
  });
  return exactKey || "";
}

async function creditWalletBoth(uid, delta, syncP2p = true) {
  const balTx = await db.ref(`users/${uid}/balance`).transaction((cur) => {
    const next = round2(Number(cur || 0) + delta);
    if (next < 0) return; // abort if deduction exceeds balance
    return next;
  });

  if (!balTx.committed) {
    return { ok: false, error: "Insufficient casino balance for deduction" };
  }

  let walletBalance = null;
  if (syncP2p) {
    const wTx = await db.ref(`wallets/${uid}`).transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      const next = round2(Number(cur.availableBalance || 0) + delta);
      if (next < 0) return;
      return {
        ...cur,
        availableBalance: next,
        lockedWithdrawalBalance: round2(Number(cur.lockedWithdrawalBalance || 0)),
        updatedAt: Date.now()
      };
    });
    if (!wTx.committed) {
      // Roll back casino balance if P2P wallet deduction failed
      await db.ref(`users/${uid}/balance`).transaction((cur) => round2(Number(cur || 0) - delta));
      return { ok: false, error: "Insufficient P2P wallet balance for deduction" };
    }
    walletBalance = round2(wTx.snapshot.val()?.availableBalance || 0);
  }

  return {
    ok: true,
    balance: round2(balTx.snapshot.val() || 0),
    walletBalance
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "betx-p2p-backend", ts: Date.now() });
});

// Transfer BetX Casino balance -> Flowx P2P availableBalance
app.post("/api/wallet/transfer-to-p2p", verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const amount = round2(req.body.amount);
    if (!Number.isFinite(amount) || amount < 100) {
      return res.status(400).json({ ok: false, error: "Minimum transfer is 100 points" });
    }

    const txRes = await db.ref(`users/${uid}/balance`).transaction((cur) => {
      const current = Number(cur || 0);
      if (current < amount) return;
      return round2(current - amount);
    });

    if (!txRes.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient BetX balance" });
    }

    await db.ref(`wallets/${uid}`).transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      return {
        ...cur,
        availableBalance: round2(Number(cur.availableBalance || 0) + amount),
        lockedWithdrawalBalance: round2(Number(cur.lockedWithdrawalBalance || 0)),
        updatedAt: Date.now()
      };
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

// Seller locks P2P points in escrow & publishes an offer (3% seller fee)
app.post("/api/p2p/offers", async (req, res) => {
  try {
    const sellerUid = String(req.body.sellerUid || "").trim();
    const rail = req.body.rail === "usdt" ? "usdt" : "inr";
    const points = round2(req.body.points);
    const destination = String(req.body.destination || "").trim();

    if (!sellerUid || !Number.isFinite(points) || points < 100 || destination.length < 4) {
      return res.status(400).json({ ok: false, error: "Invalid offer parameters" });
    }

    const txRes = await db.ref(`wallets/${sellerUid}`).transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      const avail = Number(cur.availableBalance || 0);
      if (avail < points) return;
      return {
        ...cur,
        availableBalance: round2(avail - points),
        lockedWithdrawalBalance: round2(Number(cur.lockedWithdrawalBalance || 0) + points),
        updatedAt: Date.now()
      };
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

// Buyer takes an open offer & submits UTR / txHash proof (0% buyer fee)
app.post("/api/p2p/offers/:offerId/take", async (req, res) => {
  try {
    const offerId = String(req.params.offerId || "").trim();
    const buyerUid = String(req.body.buyerUid || "").trim();
    const proof = String(req.body.proof || "").trim();

    if (!offerId || !buyerUid || proof.length < 6) {
      return res.status(400).json({ ok: false, error: "buyerUid and valid proof are required" });
    }

    const offerRef = db.ref(`p2p_offers/${offerId}`);
    const offer = (await offerRef.once("value")).val();
    if (!offer || offer.status !== "open") {
      return res.status(400).json({ ok: false, error: "Offer is no longer open" });
    }

    const proofKey = proof.replace(/[^A-Za-z0-9_-]/g, "_");
    const proofTx = await db.ref(`processed_proofs/${proofKey}`).transaction(
      (existing) => existing || { offerId, buyerUid, createdAt: Date.now() }
    );
    if (!proofTx.committed) {
      return res.status(409).json({ ok: false, error: "Duplicate proof already submitted" });
    }

    await offerRef.update({ status: "locked", buyerUid, lockedAt: Date.now() });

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

// Verify BEP-20 USDT deposit on BSC and credit BetX balance once
app.post("/api/crypto/verify-deposit", verifyFirebaseUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const txHash = String(req.body.txHash || "").trim().toLowerCase();
    const usdtRateInr = Number(req.body.usdtRateInr || 92.5);

    if (!/^0x[a-f0-9]{64}$/.test(txHash)) {
      return res.status(400).json({ ok: false, error: "Invalid BEP-20 txHash" });
    }
    if (!TREASURY_BEP20_ADDRESS) {
      return res.status(500).json({ ok: false, error: "TREASURY_BEP20_ADDRESS not configured" });
    }

    const provider = new ethers.JsonRpcProvider(BSC_RPC_URL);
    const [receipt, latestBlock] = await Promise.all([
      provider.getTransactionReceipt(txHash),
      provider.getBlockNumber()
    ]);

    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ ok: false, error: "Transaction not confirmed on BSC" });
    }
    const confirmations = latestBlock - receipt.blockNumber + 1;
    if (confirmations < 3) {
      return res.status(400).json({ ok: false, error: `Waiting for confirmations (${confirmations}/3)` });
    }

    let creditedUsdt = 0;
    for (const log of receipt.logs || []) {
      if (
        String(log.address || "").toLowerCase() === USDT_BEP20_CONTRACT &&
        String(log.topics?.[0] || "").toLowerCase() === TRANSFER_TOPIC &&
        log.topics.length >= 3
      ) {
        const toAddr = `0x${String(log.topics[2]).slice(-40)}`.toLowerCase();
        if (toAddr === TREASURY_BEP20_ADDRESS) {
          creditedUsdt += Number(ethers.formatUnits(log.data, 18));
        }
      }
    }

    if (creditedUsdt <= 0) {
      return res.status(400).json({ ok: false, error: "No USDT transfer to treasury found in tx" });
    }

    const txKey = txHash.slice(2);
    const dedupTx = await db.ref(`processed_tx_hashes/${txKey}`).transaction(
      (existing) => existing || { uid, usdt: round4(creditedUsdt), createdAt: Date.now() }
    );
    if (!dedupTx.committed) {
      return res.status(409).json({ ok: false, error: "Transaction already credited" });
    }

    const creditPoints = round2(creditedUsdt * usdtRateInr);
    await db.ref(`users/${uid}/balance`).transaction((cur) => round2(Number(cur || 0) + creditPoints));

    await db.ref(`users/${uid}/transactions/dep_${txKey.slice(0, 12)}`).set({
      id: `dep_${txKey.slice(0, 12)}`,
      uid,
      type: "USDT BEP-20 Deposit",
      amount: creditPoints,
      ref: txHash,
      status: "Completed",
      createdAt: Date.now()
    });

    return res.json({ ok: true, txHash, usdt: round4(creditedUsdt), creditedPoints });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin: approve/reject deposit or withdrawal request & sync Casino + P2P
app.post("/api/admin/requests/:reqId/action", requireAdminToken, async (req, res) => {
  try {
    const reqId = String(req.params.reqId || "").trim();
    const action = req.body.action === "approve" ? "approve" : req.body.action === "reject" ? "reject" : "";
    const syncP2p = req.body.syncP2p !== false;

    if (!reqId || !action) {
      return res.status(400).json({ ok: false, error: "reqId and action are required" });
    }

    const reqRef = db.ref(`pendingRequests/${reqId}`);
    const item = (await reqRef.once("value")).val();
    if (!item || item.status !== "Pending") {
      return res.status(400).json({ ok: false, error: "Request is not Pending" });
    }

    const uid = await resolveUserUid(item.uid, item.username);
    const amount = round2(item.amount);
    if (!uid || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, error: "Request missing valid uid or amount" });
    }

    const nextStatus = action === "approve" ? "Completed" : "Rejected";
    let result = { ok: true, balance: null, walletBalance: null };

    if (action === "approve" && item.type === "Deposit") {
      result = await creditWalletBoth(uid, amount, syncP2p);
      if (!result.ok) return res.status(400).json(result);
    } else if (action === "reject" && item.type === "Withdraw") {
      result = await creditWalletBoth(uid, amount, false);
      if (!result.ok) return res.status(400).json(result);
    }

    const resolvedAt = Date.now();
    await reqRef.update({ uid, status: nextStatus, resolvedAt });
    await db
      .ref(`users/${uid}/transactions/${reqId}`)
      .update({ status: nextStatus, resolvedAt })
      .catch(() => {});

    return res.json({
      ok: true,
      reqId,
      uid,
      status: nextStatus,
      balance: result.balance,
      walletBalance: result.walletBalance,
      syncedP2p: action === "approve" && item.type === "Deposit" && syncP2p
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin: adjust casino balance (and optionally P2P wallet)
app.post("/api/admin/wallet/adjust", requireAdminToken, async (req, res) => {
  try {
    const uid = String(req.body.uid || "").trim();
    const delta = Number(req.body.delta || 0);
    const note = String(req.body.note || "Admin adjustment").trim();
    const syncP2p = req.body.syncP2p !== false;

    if (!uid || !Number.isFinite(delta) || delta === 0) {
      return res.status(400).json({ ok: false, error: "Invalid uid or delta" });
    }

    const result = await creditWalletBoth(uid, round2(delta), syncP2p);
    if (!result.ok) return res.status(400).json(result);

    const txId = `adm_${Date.now()}`;
    await db.ref(`users/${uid}/transactions/${txId}`).set({
      id: txId,
      uid,
      type: delta > 0 ? "Admin Credit" : "Admin Debit",
      username: uid,
      amount: Math.abs(round2(delta)),
      ref: note,
      status: "Completed",
      createdAt: Date.now()
    });

    return res.json({
      ok: true,
      uid,
      balance: result.balance,
      walletBalance: result.walletBalance
    });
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
    const order = (await orderRef.once("value")).val();
    if (!order || order.status !== "pending_verification") {
      return res.status(400).json({ ok: false, error: "Order not pending verification" });
    }

    const pts = round2(order.points);
    await db.ref(`wallets/${order.sellerUid}`).transaction((w) => {
      const cur = w || { availableBalance: 0, lockedWithdrawalBalance: 0 };
      const locked = Math.max(0, round2(Number(cur.lockedWithdrawalBalance || 0) - pts));
      const avail =
        action === "reject"
          ? round2(Number(cur.availableBalance || 0) + pts)
          : round2(Number(cur.availableBalance || 0));
      return { ...cur, availableBalance: avail, lockedWithdrawalBalance: locked, updatedAt: Date.now() };
    });

    if (action === "approve") {
      await db.ref(`wallets/${order.buyerUid}/availableBalance`).transaction((cur) =>
        round2(Number(cur || 0) + pts)
      );

      const poolKey = order.rail === "usdt" ? "usdtPool" : "inrPool";
      const feeAdd = order.rail === "usdt" ? round4(order.feeAmount) : round2(order.feeAmount);
      await db.ref(`admin_fees/${poolKey}`).transaction((cur) =>
        order.rail === "usdt" ? round4(Number(cur || 0) + feeAdd) : round2(Number(cur || 0) + feeAdd)
      );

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

    const txRes = await db.ref(`admin_fees/${sourcePool}`).transaction((cur) => {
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
  console.log(`BetX / Flowx backend running on :${PORT}`);
});
