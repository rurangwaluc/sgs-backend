"use strict";

const { db } = require("../config/db");
const { sql } = require("drizzle-orm");
const { cashLedger } = require("../db/schema/cash_ledger.schema");
const { auditLogs } = require("../db/schema/audit_logs.schema");

const LOCK_KEY = Object.freeze({ CASH: 1, BANK: 2, MOMO: 3 });
const rowsOf = (result) => result?.rows || result || [];

function fail(code, message, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = status;
  throw error;
}

function validateTransfer(input) {
  const locationId = Number(input.locationId);
  const actorId = Number(input.actorId);
  const amount = Number(input.amount);
  const source = String(input.source || "").trim().toUpperCase();
  const destination = String(input.destination || "").trim().toUpperCase();
  const idempotencyKey = String(input.idempotencyKey || "").trim();
  if (!Number.isSafeInteger(locationId) || locationId < 1) fail("BAD_LOCATION", "Select a valid branch");
  if (!Number.isSafeInteger(actorId) || actorId < 1) fail("BAD_ACTOR", "Invalid user");
  if (!Number.isSafeInteger(amount) || amount <= 0) fail("BAD_AMOUNT", "Enter a positive whole RWF amount");
  if (!LOCK_KEY[source] || !LOCK_KEY[destination]) fail("BAD_METHOD", "Select Cash, MoMo or Bank");
  if (source === destination) fail("SAME_METHOD", "Choose a different destination");
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(idempotencyKey)) fail("BAD_REQUEST_KEY", "A unique transfer request key is required");
  const reference = String(input.reference || "").trim().slice(0, 80);
  const note = String(input.note || "").trim().slice(0, 300);
  return { locationId, actorId, amount, source, destination, idempotencyKey, reference, note };
}

async function getBalance(tx, locationId, method) {
  const result = await tx.execute(sql`
    SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount
                             WHEN direction = 'OUT' THEN -amount
                             ELSE 0 END), 0)::bigint AS balance
    FROM cash_ledger
    WHERE location_id = ${locationId} AND method = ${method}
  `);
  const balance = Number(rowsOf(result)[0]?.balance ?? 0);
  if (!Number.isSafeInteger(balance)) fail("INVALID_BALANCE", "Balance cannot be safely calculated", 409);
  return balance;
}

async function createMoneyTransfer(input) {
  const v = validateTransfer(input);
  const transferRef = `BCSTR:${v.idempotencyKey}`;
  return db.transaction(async (tx) => {
    const loc = rowsOf(await tx.execute(sql`
      SELECT id, status FROM locations WHERE id = ${v.locationId} LIMIT 1
    `))[0];
    if (!loc || String(loc.status).toUpperCase() !== "ACTIVE") fail("BAD_LOCATION", "Select an active branch");

    // Every transfer locks both accounts in a stable order. Expense posting uses
    // the same (branch, method) advisory lock for source funds.
    for (const key of [LOCK_KEY[v.source], LOCK_KEY[v.destination]].sort((a, b) => a - b)) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${v.locationId}, ${key})`);
    }

    const earlier = rowsOf(await tx.execute(sql`
      SELECT id, amount, method, note FROM cash_ledger
      WHERE location_id = ${v.locationId} AND type = 'TRANSFER_OUT'
        AND direction = 'OUT' AND reference = ${transferRef}
      LIMIT 1
    `))[0];
    if (earlier) {
      // Never reuse an idempotency key with different transfer content.
      const expectedNote = JSON.stringify({ destination: v.destination, reference: v.reference, note: v.note });
      if (Number(earlier.amount) !== v.amount || earlier.method !== v.source || earlier.note !== expectedNote) {
        fail("KEY_REUSED", "This request key belongs to another transfer", 409);
      }
      return { id: Number(earlier.id), duplicate: true, source: v.source, destination: v.destination, amount: v.amount };
    }

    const balance = await getBalance(tx, v.locationId, v.source);
    if (balance < v.amount) {
      fail("INSUFFICIENT_FUNDS", `Insufficient ${v.source} balance. Available: RWF ${Math.max(0, balance).toLocaleString()}`, 409);
    }
    const meta = JSON.stringify({ destination: v.destination, reference: v.reference, note: v.note });
    const [debit] = await tx.insert(cashLedger).values({
      locationId: v.locationId, cashierId: v.actorId, type: "TRANSFER_OUT", direction: "OUT",
      amount: v.amount, method: v.source, reference: transferRef, note: meta,
    }).returning({ id: cashLedger.id });
    await tx.insert(cashLedger).values({
      locationId: v.locationId, cashierId: v.actorId, type: "TRANSFER_IN", direction: "IN",
      amount: v.amount, method: v.destination, reference: transferRef,
      note: JSON.stringify({ source: v.source, reference: v.reference, note: v.note }),
    });
    await tx.insert(auditLogs).values({
      locationId: v.locationId, userId: v.actorId, action: "MONEY_TRANSFER_CREATE",
      entity: "cash_ledger", entityId: debit.id,
      description: `Internal transfer ${v.source} to ${v.destination}, RWF ${v.amount}`,
    });
    return { id: debit.id, duplicate: false, source: v.source, destination: v.destination,
      amount: v.amount, sourceBalance: balance - v.amount };
  });
}

async function listMoneyTransfers({ locationId, limit = 50 }) {
  const locId = Number(locationId);
  if (!Number.isSafeInteger(locId) || locId < 1) fail("BAD_LOCATION", "Select a valid branch");
  const safeLimit = Number.isSafeInteger(Number(limit)) ? Math.min(100, Math.max(1, Number(limit))) : 50;
  const result = await db.execute(sql`
    SELECT o.id, o.location_id AS "locationId", o.cashier_id AS "actorId",
           o.amount, o.method AS source, i.method AS destination,
           o.note, o.created_at AS "createdAt"
    FROM cash_ledger o
    JOIN cash_ledger i ON i.location_id = o.location_id
      AND i.reference = o.reference AND i.type = 'TRANSFER_IN' AND i.direction = 'IN'
    WHERE o.location_id = ${locId} AND o.type = 'TRANSFER_OUT'
      AND o.direction = 'OUT' AND o.reference LIKE 'BCSTR:%'
    ORDER BY o.id DESC LIMIT ${safeLimit}
  `);
  return rowsOf(result).map((row) => {
    let detail = {};
    try { detail = JSON.parse(row.note || "{}"); } catch (_) { /* legacy data */ }
    return { id: Number(row.id), locationId: Number(row.locationId), actorId: Number(row.actorId),
      amount: Number(row.amount), source: row.source, destination: row.destination,
      reference: detail.reference || "", note: detail.note || "", createdAt: row.createdAt };
  });
}

module.exports = { validateTransfer, createMoneyTransfer, listMoneyTransfers };
