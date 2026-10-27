"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const target = new URL(process.env.DATABASE_URL || "http://invalid");
if (process.env.BCS_TEST_MODE !== "1" || target.hostname !== "127.0.0.1" || target.port !== "5432" || target.pathname !== "/bcs_test" || process.env.PG_SSL !== "false") {
  throw new Error("STOP: This test only runs on local bcs_test PostgreSQL.");
}
const { pool } = require("../src/config/db");
const service = require("../src/services/expenseRequestsService");
const locationId = 1;
const staff = { userId: 1, locationId, role: "admin" };
const owner = { userId: 1, locationId, role: "owner" };
const ref = `EXPTEST${Date.now()}`;
async function balance() {
  const r = await pool.query("SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount WHEN direction='OUT' THEN -amount ELSE 0 END),0)::bigint AS amount FROM cash_ledger WHERE location_id=$1 AND method='CASH'", [locationId]);
  return Number(r.rows[0].amount);
}
async function expenseCounts() {
  const r = await pool.query("SELECT count(*)::int AS n FROM expenses WHERE reference LIKE $1", [ref+"%"]);
  return r.rows[0].n;
}
async function ledgerCounts() {
  const r = await pool.query("SELECT count(*)::int AS n FROM cash_ledger WHERE reference LIKE $1 AND type='OPERATING_EXPENSE'", [ref+"%"]);
  return r.rows[0].n;
}
async function create(suffix, amount=100) {
  return service.createExpenseRequest({locationId,category:"GENERAL",amount,method:"CASH",reference:ref+suffix,note:"Local isolated test"},staff);
}
test("BCS expense approval, rejection, duplicate and insufficient balance (local DB only)", async () => {
  try {
    const t = await pool.query("SELECT to_regclass('public.expense_requests') AS table_name");
    assert.ok(t.rows[0].table_name, "expense_requests table is missing: apply local SQL first");
    const before = await balance();
    assert.ok(before >= 100, "Seeded CASH balance must be at least 100 RWF");
    const beforeExpenses = await expenseCounts();
    const beforeLedgers = await ledgerCounts();
    const pending = await create("A", 100);
    assert.equal(pending.status, "PENDING");
    assert.equal(await balance(), before, "Pending request must not deduct cash");
    assert.equal(await expenseCounts(), beforeExpenses, "Pending request must not create expense");
    await assert.rejects(() => service.decideExpenseRequest({requestId:pending.id,decision:"APPROVE"},staff), e => e.code === "FORBIDDEN");
    assert.equal(await balance(), before);
    const approved = await service.decideExpenseRequest({requestId:pending.id,decision:"APPROVE"},owner);
    assert.equal(approved.request.status, "APPROVED");
    assert.ok(approved.expense?.id);
    assert.equal(await balance(), before-100, "Approval deducts exactly 100 RWF");
    assert.equal(await expenseCounts(), beforeExpenses+1);
    assert.equal(await ledgerCounts(), beforeLedgers+1);
    await assert.rejects(() => service.decideExpenseRequest({requestId:pending.id,decision:"APPROVE"},owner), e=>e.code==="BAD_STATUS");
    assert.equal(await balance(), before-100, "Duplicate approval must not deduct again");
    const rejectedRequest = await create("B",100);
    const rejected = await service.decideExpenseRequest({requestId:rejectedRequest.id,decision:"REJECT",ownerDecisionNote:"Local test rejection"},owner);
    assert.equal(rejected.request.status,"REJECTED");
    assert.equal(await balance(),before-100);
    await assert.rejects(() => service.decideExpenseRequest({requestId:rejectedRequest.id,decision:"APPROVE"},owner),e=>e.code==="BAD_STATUS");
    const tooLarge = await create("C", Math.max(before+100,100000000));
    await assert.rejects(() => service.decideExpenseRequest({requestId:tooLarge.id,decision:"APPROVE"},owner), e=>e.code==="INSUFFICIENT_FUNDS");
    const pendingStatus = await pool.query("SELECT status,posted_expense_id FROM expense_requests WHERE id=$1",[tooLarge.id]);
    assert.equal(pendingStatus.rows[0].status,"PENDING");
    assert.equal(pendingStatus.rows[0].posted_expense_id,null);
    assert.equal(await balance(),before-100);
    assert.equal(await expenseCounts(),beforeExpenses+1);
    assert.equal(await ledgerCounts(),beforeLedgers+1);
    console.log("PASS: Pending requests leave money untouched");
    console.log("PASS: Staff cannot approve");
    console.log("PASS: Owner approval deducts once with one ledger entry");
    console.log("PASS: Duplicate approval rejected");
    console.log("PASS: Rejected request does not deduct");
    console.log("PASS: Insufficient funds rolls back approval");
  } finally { await pool.end(); }
});
