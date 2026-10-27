
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const url = new URL(process.env.DATABASE_URL || "http://invalid");

if (
  process.env.BCS_TEST_MODE !== "1" ||
  url.hostname !== "127.0.0.1" ||
  url.port !== "5432" ||
  url.pathname !== "/bcs_test" ||
  process.env.PG_SSL !== "false"
) {
  throw new Error("STOP: Tests require isolated local bcs_test.");
}

const { pool } = require("../src/config/db");
const transfers = require("../src/services/moneyTransfersService");

const locationId = 1;
const actorId = 1;
const referenceKey = `bcsintegration${Date.now()}`;

async function balances() {
  const result = await pool.query(
    `SELECT method,
            COALESCE(SUM(
              CASE
                WHEN direction = 'IN' THEN amount
                WHEN direction = 'OUT' THEN -amount
                ELSE 0
              END
            ), 0)::bigint AS balance
     FROM cash_ledger
     WHERE location_id = $1
     GROUP BY method`,
    [locationId]
  );

  return Object.fromEntries(
    result.rows.map((row) => [row.method, Number(row.balance)])
  );
}

test("BCS money transfer financial integrity", async () => {
  try {
    const before = await balances();

    assert.equal(before.CASH, 10000);
    assert.equal(before.MOMO || 0, 0);

    const input = {
      locationId,
      actorId,
      amount: 3000,
      source: "CASH",
      destination: "MOMO",
      idempotencyKey: referenceKey,
      reference: "BCS integration test",
      note: "Local test only",
    };

    const created = await transfers.createMoneyTransfer(input);

    assert.equal(created.duplicate, false);

    const after = await balances();

    assert.equal(after.CASH, 7000);
    assert.equal(after.MOMO, 3000);

    const duplicate = await transfers.createMoneyTransfer(input);

    assert.equal(duplicate.duplicate, true);

    assert.deepEqual(await balances(), after);

    await assert.rejects(
      () =>
        transfers.createMoneyTransfer({
          ...input,
          amount: 999999,
          idempotencyKey: referenceKey + "over",
        }),
      (error) => error.code === "INSUFFICIENT_FUNDS"
    );

    assert.deepEqual(await balances(), after);

    const ledger = await pool.query(
      `SELECT type, direction, amount, method
       FROM cash_ledger
       WHERE reference = $1
       ORDER BY id`,
      [`BCSTR:${referenceKey}`]
    );

    assert.equal(ledger.rowCount, 2);
    assert.deepEqual(
      ledger.rows.map((row) => [
        row.type,
        row.direction,
        row.amount,
        row.method,
      ]),
      [
        ["TRANSFER_OUT", "OUT", 3000, "CASH"],
        ["TRANSFER_IN", "IN", 3000, "MOMO"],
      ]
    );

    console.log("PASS: Successful transfer");
    console.log("PASS: Correct Cash and MoMo balances");
    console.log("PASS: Duplicate request protection");
    console.log("PASS: Insufficient-funds protection");
    console.log("PASS: Paired ledger records");
  } finally {
    await pool.end();
  }
});
