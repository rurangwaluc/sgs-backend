"use strict";
const service = require("../services/moneyTransfersService");
const isActualOwner = (request) => String(request.user?.role || "").trim().toLowerCase() === "owner";

async function createTransfer(request, reply) {
  if (!isActualOwner(request)) return reply.status(403).send({ error: "Only the owner can transfer money" });
  try {
    const transfer = await service.createMoneyTransfer({ ...request.body, actorId: request.user.id });
    return reply.status(transfer.duplicate ? 200 : 201).send({ ok: true, transfer });
  } catch (error) {
    if (error.statusCode) return reply.status(error.statusCode).send({ error: error.message, code: error.code });
    request.log.error(error);
    return reply.status(500).send({ error: "Unable to transfer money" });
  }
}

async function listTransfers(request, reply) {
  if (!isActualOwner(request)) return reply.status(403).send({ error: "Only the owner can view transfers" });
  try {
    const transfers = await service.listMoneyTransfers(request.query || {});
    return reply.send({ ok: true, transfers });
  } catch (error) {
    if (error.statusCode) return reply.status(error.statusCode).send({ error: error.message, code: error.code });
    request.log.error(error);
    return reply.status(500).send({ error: "Unable to list transfers" });
  }
}
module.exports = { createTransfer, listTransfers };
