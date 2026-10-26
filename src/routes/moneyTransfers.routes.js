"use strict";
const { createTransfer, listTransfers } = require("../controllers/moneyTransfersController");
async function moneyTransfersRoutes(app) {
  app.post("/owner/money-transfers", { bodyLimit: 8192 }, createTransfer);
  app.get("/owner/money-transfers", listTransfers);
}
module.exports = { moneyTransfersRoutes };
