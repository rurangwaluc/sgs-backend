"use strict";
const { sql } = require("drizzle-orm");
const KEY = Object.freeze({ CASH: 1, BANK: 2, MOMO: 3, CARD: 4, OTHER: 5 });
function validId(value, label) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error(`Invalid ${label}`), { statusCode: 400, code: "BAD_FINANCIAL_INPUT" });
  return id;
}
async function lockMethod(tx, locationId, method) {
  const loc = validId(locationId, "branch");
  const m = String(method || "").trim().toUpperCase();
  if (!KEY[m]) throw Object.assign(new Error("Invalid payment method"), { statusCode: 400, code: "BAD_PAYMENT_METHOD" });
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${loc}, ${KEY[m]})`);
  return { loc, method: m };
}
async function assertAvailable(tx, { locationId, method, amount }) {
  const { loc, method: m } = await lockMethod(tx, locationId, method);
  const value = Number(amount);
  if (!Number.isSafeInteger(value) || value <= 0) throw Object.assign(new Error("Enter a positive whole RWF amount"), { statusCode: 400, code: "BAD_AMOUNT" });
  const result = await tx.execute(sql`
    SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount WHEN direction = 'OUT' THEN -amount ELSE 0 END), 0)::bigint AS balance
    FROM cash_ledger WHERE location_id = ${loc} AND method = ${m}
  `);
  const available = Number((result?.rows || result || [])[0]?.balance ?? 0);
  if (!Number.isSafeInteger(available)) throw Object.assign(new Error("Unable to verify balance safely"), { statusCode: 409, code: "INVALID_BALANCE" });
  if (value > available) throw Object.assign(new Error(`Insufficient ${m} funds. Available: RWF ${Math.max(0,available).toLocaleString()}`), { statusCode: 409, code: "INSUFFICIENT_FUNDS" });
  return available;
}
module.exports = { lockMethod, assertAvailable };
