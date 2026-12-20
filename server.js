import express from "express";
import cors from "cors";
import admin from "firebase-admin";
import { ethers } from "ethers";

const app = express();
app.use(cors());
app.use(express.json());

// Firebase Admin Setup (Set FIREBASE_SERVICE_ACCOUNT & FIREBASE_DB_URL in Render Env)
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: process.env.FIREBASE_DB_URL,
});
const db = admin.database();

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "CHANGE_ME_ADMIN_SECRET";
const FEE_RATE = 0.03; // 3% Seller withdrawal fee
const PTS_PER_USDT = 100; // 100 pts = 1 USDT | 1 pt = ₹1

const BSC_RPC = process.env.BSC_RPC || "https://bsc-dataseed.binance.org/";
const USDT_BEP20 = "0x55d398326f99059fF775485246999027B3197955";
const ERC20_ABI = [
  "function transfer(address to, uint256 value) returns (bool)",
];

function requireAdmin(req, res, next) {
  if (req.headers["x-admin-token"] !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
}

// 1. SELLER POSTS OFFER (Locks points atomically & computes 3% fee server-side)
app.post("/api/p2p/offers", async (req, res) => {
  try {
    const { sellerUid, rail, points, destination } = req.body;
    const pts = Number(points);
    if (!sellerUid || !["inr", "usdt"].includes(rail) || !Number.isFinite(pts) || pts < 100) {
      return res.status(400).json({ ok: false, error: "Invalid sellerUid, rail, or points (min 100)" });
    }
    if (!destination || String(destination).trim().length < 5) {
      return res.status(400).json({ ok: false, error: "Valid UPI/Bank or BEP-20 address required" });
    }

    const grossAmount = rail === "usdt" ? Number((pts / PTS_PER_USDT).toFixed(4)) : Number(pts.toFixed(2));
    const feeAmount = Number((grossAmount * FEE_RATE).toFixed(rail === "usdt" ? 4 : 2));
    const netPayout = Number((grossAmount - feeAmount).toFixed(rail === "usdt" ? 4 : 2));

    // Lock seller points to prevent double-spend
    const walletRef = db.ref(`wallets/${sellerUid}`);
    const tx = await walletRef.transaction((w) => {
      if (!w) return w;
      const avail = Number(w.availableBalance || 0);
      if (avail < pts) return; // abort: insufficient balance
      w.availableBalance = Number((avail - pts).toFixed(2));
      w.lockedWithdrawalBalance = Number((Number(w.lockedWithdrawalBalance || 0) + pts).toFixed(2));
      return w;
    });

    if (!tx.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient available points in seller wallet" });
    }

    const offerId = `off_${Date.now()}`;
    const offer = {
      offerId,
      sellerUid: String(sellerUid).trim(),
      rail,
      points: pts,
      payAmount: grossAmount, // Full amount buyer pays (no fee shown to buyer)
      feeAmount,              // 3% fee deducted from seller (shown to seller & admin)
      netPayout,              // 97% seller receives
      destination: String(destination).trim(),
      status: "open",
      createdAt: Date.now(),
    };

    await db.ref(`p2p_offers/${offerId}`).set(offer);
    res.json({ ok: true, offerId, offer });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Fallback endpoint if Firebase RTDB socket is blocked
app.get("/api/p2p/offers", async (req, res) => {
  const snap = await db.ref("p2p_offers").once("value");
  const raw = snap.val() || {};
  const status = req.query.status || "open";
  const offers = Object.values(raw).filter((o) => o && o.status === status);
  res.json({ ok: true, offers });
});

// 2. BUYER CLAIMS OFFER (Atomic status flip: open -> pending_verification)
app.post("/api/p2p/offers/:offerId/take", async (req, res) => {
  try {
    const { offerId } = req.params;
    const { buyerUid, proof } = req.body;
    if (!buyerUid || !proof || String(proof).trim().length < 6) {
      return res.status(400).json({ ok: false, error: "Buyer UID and payment proof (UTR/txHash) required" });
    }

    // Prevent duplicate proof reuse
    const safeProof = String(proof).trim().toLowerCase().replace(/[^a-z0-9]/g, "_");
    const proofRef = db.ref(`processed_proofs/${safeProof}`);
    const proofCheck = await proofRef.once("value");
    if (proofCheck.exists()) {
      return res.status(400).json({ ok: false, error: "This UTR / txHash has already been submitted" });
    }

    // Atomically lock the offer so two buyers can't grab it
    const offerRef = db.ref(`p2p_offers/${offerId}`);
    const tx = await offerRef.transaction((o) => {
      if (!o || o.status !== "open") return;
      o.status = "pending_verification";
      o.buyerUid = String(buyerUid).trim();
      o.proof = String(proof).trim();
      o.matchedAt = Date.now();
      return o;
    });

    if (!tx.committed) {
      return res.status(409).json({ ok: false, error: "Offer is no longer available" });
    }

    await proofRef.set({ offerId, buyerUid, ts: Date.now() });

    const matched = tx.snapshot.val();
    const orderId = `ord_${Date.now()}`;
    await db.ref(`p2p_orders/${orderId}`).set({
      orderId,
      offerId,
      sellerUid: matched.sellerUid,
      buyerUid: matched.buyerUid,
      rail: matched.rail,
      points: matched.points,
      payAmount: matched.payAmount,
      feeAmount: matched.feeAmount,
      netPayout: matched.netPayout,
      destination: matched.destination,
      proof: matched.proof,
      status: "pending_verification",
      createdAt: Date.now(),
    });

    res.json({ ok: true, orderId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 3. ADMIN APPROVE (v) OR REJECT
app.post("/api/admin/orders/:orderId/action", requireAdmin, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { action } = req.body; // "approve" or "reject"
    if (!["approve", "reject"].includes(action)) {
      return res.status(400).json({ ok: false, error: "Action must be approve or reject" });
    }

    const orderRef = db.ref(`p2p_orders/${orderId}`);
    const snap = await orderRef.once("value");
    const ord = snap.val();
    if (!ord || ord.status !== "pending_verification") {
      return res.status(400).json({ ok: false, error: "Order not found or already processed" });
    }

    if (action === "approve") {
      // Clear seller's locked points
      await db.ref(`wallets/${ord.sellerUid}/lockedWithdrawalBalance`).transaction((v) =>
        Math.max(0, Number(((Number(v || 0)) - ord.points).toFixed(2)))
      );
      // Credit buyer with 100% of points (0% buyer fee)
      await db.ref(`wallets/${ord.buyerUid}/availableBalance`).transaction((v) =>
        Number(((Number(v || 0)) + ord.points).toFixed(2))
      );
      // Credit 3% seller fee to admin_fees pool
      const poolKey = ord.rail === "usdt" ? "usdtPool" : "inrPool";
      await db.ref(`admin_fees/${poolKey}`).transaction((v) =>
        Number(((Number(v || 0)) + ord.feeAmount).toFixed(ord.rail === "usdt" ? 4 : 2))
      );
      await orderRef.update({ status: "approved", verifiedMark: "v", resolvedAt: Date.now() });
      await db.ref(`p2p_offers/${ord.offerId}`).update({ status: "completed" });
    } else {
      // Refund seller's locked points back to availableBalance
      await db.ref(`wallets/${ord.sellerUid}`).transaction((w) => {
        if (!w) return w;
        w.lockedWithdrawalBalance = Math.max(0, Number(((Number(w.lockedWithdrawalBalance || 0)) - ord.points).toFixed(2)));
        w.availableBalance = Number(((Number(w.availableBalance || 0)) + ord.points).toFixed(2));
        return w;
      });
      await orderRef.update({ status: "rejected", resolvedAt: Date.now() });
      await db.ref(`p2p_offers/${ord.offerId}`).update({ status: "cancelled" });
    }

    res.json({ ok: true, orderId, action });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 4. ADMIN WITHDRAW 3% FEE POOL TO USDT BUYER
app.post("/api/admin/fees/withdraw-usdt", requireAdmin, async (req, res) => {
  try {
    const { sourcePool, amount, usdtRateInr, buyerAddress, manualTxHash } = req.body;
    if (!ethers.isAddress(buyerAddress)) {
      return res.status(400).json({ ok: false, error: "Invalid BEP-20 address" });
    }
    const rawAmt = Number(amount);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      return res.status(400).json({ ok: false, error: "Invalid amount" });
    }
    const usdtToSend = sourcePool === "inrPool"
      ? Number((rawAmt / Number(usdtRateInr)).toFixed(6))
      : Number(rawAmt.toFixed(6));

    const poolRef = db.ref(`admin_fees/${sourcePool}`);
    const txRes = await poolRef.transaction((bal) => {
      const curr = Number(bal || 0);
      if (curr < rawAmt) return;
      return Number((curr - rawAmt).toFixed(6));
    });
    if (!txRes.committed) {
      return res.status(400).json({ ok: false, error: "Insufficient balance in " + sourcePool });
    }

    let finalTxHash = manualTxHash || null;
    if (!finalTxHash && process.env.ADMIN_HOT_WALLET_PK) {
      const provider = new ethers.JsonRpcProvider(BSC_RPC);
      const wallet = new ethers.Wallet(process.env.ADMIN_HOT_WALLET_PK, provider);
      const usdt = new ethers.Contract(USDT_BEP20, ERC20_ABI, wallet);
      const units = ethers.parseUnits(usdtToSend.toFixed(6), 18); // BEP-20 USDT uses 18 decimals
      const tx = await usdt.transfer(buyerAddress, units);
      await tx.wait(1);
      finalTxHash = tx.hash;
    }

    const payoutId = `feepay_${Date.now()}`;
    await db.ref(`admin_fee_payouts/${payoutId}`).set({
      payoutId, sourcePool, deductedAmount: rawAmt, usdtSent: usdtToSend, buyerAddress, txHash: finalTxHash, createdAt: Date.now(),
    });
    res.json({ ok: true, payoutId, usdtSent: usdtToSend, txHash: finalTxHash });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`BetX P2P running on :${PORT}`));
