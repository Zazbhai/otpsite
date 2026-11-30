// Serialize wallet transactions for the same customer in this process. MongoDB
// still provides the financial guarantees across processes; this queue only
// avoids starting competing snapshots that repeatedly abort on one user row.
const queues = new Map();
let totalPending = 0;
const MAX_PER_USER = 256;
const MAX_PENDING = 2048;

async function runWalletTask(userId, task) {
  const key = String(userId);
  const previous = queues.get(key);
  if ((previous?.pending || 0) >= MAX_PER_USER || totalPending >= MAX_PENDING) {
    throw new Error("WALLET_BUSY");
  }
  const entry = previous || { tail: Promise.resolve(), pending: 0 };
  queues.set(key, entry);
  entry.pending++;
  totalPending++;
  const operation = entry.tail.then(task);
  // Keep a rejection from poisoning the next customer's transaction.
  entry.tail = operation.catch(() => {});
  try { return await operation; }
  finally {
    entry.pending--;
    totalPending--;
    if (!entry.pending && queues.get(key) === entry) queues.delete(key);
  }
}

module.exports = { runWalletTask };
