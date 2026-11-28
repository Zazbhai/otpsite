// Revenue and successful-order metrics follow durable OTP receipt, not the
// lifecycle status: multi-OTP activations can remain active after success.
function mongoOrderSuccessFilter() {
  return { $or: [
    { otp: { $nin: ["", null] } },
    { all_otps: { $elemMatch: { $nin: ["", null] } } },
  ] };
}

function mongoOrderSuccessExpression() {
  return { $or: [
    { $ne: [{ $ifNull: ["$otp", ""] }, ""] },
    { $gt: [{ $size: { $filter: {
      input: { $ifNull: ["$all_otps", []] },
      as: "code",
      cond: { $and: [{ $ne: ["$$code", ""] }, { $ne: ["$$code", null] }] },
    } } }, 0] },
  ] };
}

function mysqlOrderSuccessFilter(Op) {
  return { [Op.or]: [
    { otp: { [Op.ne]: "" } },
    { all_otps: { [Op.notIn]: ["", "[]"] } },
  ] };
}

module.exports = { mongoOrderSuccessFilter, mongoOrderSuccessExpression, mysqlOrderSuccessFilter };
