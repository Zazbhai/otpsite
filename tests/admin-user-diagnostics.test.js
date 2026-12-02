const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Op } = require("sequelize");
const sift = require("sift").default;
const root = path.resolve(__dirname, "..");
const userId = "6b0d3e0b585d2f7ddf7d9933";

function load(dbType) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, "utils/adminUserDiagnostics.js"), "utf8"), {
    module,
    require(name) {
      if (name === "./db") return { DB_TYPE: dbType };
      if (name.startsWith("./")) return require(path.join(root, "utils", name));
      return require(name);
    },
  });
  return module.exports;
}

function request(query = {}) {
  return { ...query, range: query.range || "date", date: query.date || "2026-12-01" };
}

function matchesWhere(row, where) {
  return Reflect.ownKeys(where).every(key => {
    const value = where[key];
    if (key === Op.and) return value.every(part => matchesWhere(row, part));
    if (key === Op.or) return value.some(part => matchesWhere(row, part));
    if (key === "createdAt") return Reflect.ownKeys(value).every(op => op === Op.gte
      ? row.createdAt >= value[op] : op === Op.lt ? row.createdAt < value[op] : row.createdAt.getTime() === value.getTime());
    return row[key] === value;
  });
}

function fakeResponse() {
  return {
    headers: {}, chunks: [],
    setHeader(name, value) { this.headers[name] = value; },
    write(value) { this.chunks.push(value); return true; },
    end() { this.ended = true; },
    once() {},
    text() { return this.chunks.join(""); },
  };
}

for (const dbType of ["mongodb", "mysql"]) {
  test(dbType + ": failure diagnostics group recurring issue categories and paginate recent records", async () => {
    const api = load(dbType);
    const records = [
      { user_id: userId, action: "getNumber", failure_type: "timeout", http_status: 408, message: "fetch failed", createdAt: new Date("2026-12-01T04:00:00Z"), attempts: 2, service: "Chat", order_id: "ORD-1" },
      { user_id: userId, action: "getNumber", failure_type: "timeout", http_status: 408, message: "provider timed out", createdAt: new Date("2026-12-01T05:00:00Z"), attempts: 1, service: "Chat", order_id: "ORD-2" },
      { user_id: userId, action: "getNumber", failure_type: "http_error", http_status: 500, message: "provider unavailable", createdAt: new Date("2026-12-01T06:00:00Z"), attempts: 3, service: "Mail", order_id: "ORD-3" },
      { user_id: userId, action: "getStatus", failure_type: "timeout", http_status: 408, message: "ignore other action", createdAt: new Date("2026-12-01T06:30:00Z") },
      { user_id: "other", action: "getNumber", failure_type: "timeout", http_status: 408, message: "ignore other user", createdAt: new Date("2026-12-01T06:30:00Z") },
      { user_id: userId, action: "getNumber", failure_type: "timeout", http_status: 408, message: "ignore previous day", createdAt: new Date("2026-11-30T18:29:00Z") },
    ];
    const observed = [];
    let provider;
    if (dbType === "mysql") {
      provider = {
        findAll: async options => {
          observed.push(options);
          if (options.group) {
            const groups = new Map();
            for (const row of records.filter(row => matchesWhere(row, options.where))) {
              const key = row.failure_type + "/" + row.http_status;
              const group = groups.get(key) || { failure_type: row.failure_type, http_status: row.http_status, example_message: row.message, occurrences: 0 };
              group.occurrences++; groups.set(key, group);
            }
            return [...groups.values()].sort((a, b) => b.occurrences - a.occurrences).slice(0, options.limit);
          }
          if (options.attributes.length === 1) return [{ count: records.filter(row => matchesWhere(row, options.where)).length }];
          return records.filter(row => matchesWhere(row, options.where)).sort((a, b) => b.createdAt - a.createdAt).slice(options.offset, options.offset + options.limit);
        },
      };
    } else {
      provider = {
        aggregate: pipeline => ({ option: options => {
          assert.equal(options.maxTimeMS, 15000);
          const matched = records.filter(sift(pipeline[0].$match));
          const groups = new Map();
          for (const row of matched) {
            const key = row.failure_type + "/" + row.http_status;
            const group = groups.get(key) || { _id: { failure_type: row.failure_type, http_status: row.http_status }, example_message: row.message, occurrences: 0 };
            group.occurrences++; groups.set(key, group);
          }
          return Promise.resolve([...groups.values()].sort((a, b) => b.occurrences - a.occurrences).slice(0, pipeline[3].$limit).map(group => ({
            failure_type: group._id.failure_type, http_status: group._id.http_status,
            example_message: group.example_message, occurrences: group.occurrences,
          })));
        } }),
        countDocuments: async filter => records.filter(sift(filter)).length,
        find: filter => {
          let rows = records.filter(sift(filter));
          const query = {
            select() { return query; }, sort() { rows.sort((a, b) => b.createdAt - a.createdAt); return query; },
            skip(n) { rows = rows.slice(n); return query; }, limit(n) { rows = rows.slice(0, n); return query; },
            lean: async () => rows,
          };
          return query;
        },
      };
    }
    const first = await api.failureBreakdown({ ProviderApiFailure: provider, userId, query: request({ limit: 1 }) });
    assert.equal(first.total_failures, 3);
    assert.equal(first.causes[0].failure_type, "timeout");
    assert.equal(first.causes[0].occurrences, 2);
    assert.equal(first.recent.length, 1);
    assert.equal(first.recent[0].order_id, "ORD-3");
    assert.equal(first.has_more, true);
    const second = await api.failureBreakdown({ ProviderApiFailure: provider, userId, query: request({ limit: 2, offset: 2 }) });
    assert.equal(second.recent.length, 1);
    assert.equal(second.has_more, false);
    if (dbType === "mysql") {
      assert.deepEqual(Array.from(observed[0].group), ["failure_type", "http_status"]);
      assert.equal(observed.at(-1).offset, 2);
    }
  });

  test(dbType + ": selected day/time window uses India-local half-open bounds", () => {
    const api = load(dbType), range = api.userPeriod(request({ from_time: "12:30", to_time: "13:15" }));
    assert.equal(range.start.toISOString(), "2026-12-01T07:00:00.000Z");
    assert.equal(range.end.toISOString(), "2026-12-01T07:45:00.000Z");
    assert.equal(range.time_from, "12:30");
    assert.equal(range.time_to, "13:15");
    const today = api.userPeriod({ range: "today" }).date;
    const expectedYesterday = new Date(Date.parse(today + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
    assert.equal(api.userPeriod({ range: "yesterday" }).date, expectedYesterday);
    assert.throws(() => api.userPeriod(request({ from_time: "13:15", to_time: "12:30" })), /Time window must end/);
    assert.throws(() => api.userPeriod(request({ from_time: "bad", to_time: "13:30" })), /Invalid from time/);
    assert.throws(() => api.userPeriod({ range: "all", from_time: "10:00", to_time: "11:00" }), /selected day/);
  });
}

test("failure CSV exports grouped occurrence totals and CSV-safe provider messages", async () => {
  const api = load("mongodb");
  const rows = [
    { user_id: userId, action: "getNumber", failure_type: "timeout", http_status: 408, message: '=HYPERLINK("x")', createdAt: new Date("2026-12-01T04:00:00Z") },
    { user_id: userId, action: "getNumber", failure_type: "timeout", http_status: 408, message: "retry", createdAt: new Date("2026-12-01T05:00:00Z") },
  ];
  const ProviderApiFailure = {
    aggregate: pipeline => ({ option: async () => [{
      failure_type: "timeout", http_status: 408, example_message: '=HYPERLINK("x")', occurrences: 2,
      first_seen: rows[0].createdAt, last_seen: rows[1].createdAt,
    }] }),
    countDocuments: async () => 2,
    find: () => ({ select() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] }),
  };
  const res = fakeResponse();
  await api.streamFailureCsv({ ProviderApiFailure, userId, query: request(), res });
  assert.equal(res.ended, true);
  assert.match(res.headers["Content-Disposition"], /number-failures\.csv/);
  assert.match(res.text(), /"timeout","408","'=HYPERLINK\(""x""\)","2"/);
});

test("orders CSV streams all selected Mongo rows including full order status fields", async () => {
  const api = load("mongodb"), output = fakeResponse();
  let filter, selected, sorted;
  const rows = [{ order_id: "ORD-1", external_order_id: "provider-1", provider_order_id: "provider-1", server_id: "s1",
    server_name: "Server 1", service_name: "Chat", country: "22", phone: "+910123", cost: 2.5, status: "completed", otp: "code 1234", all_otps: ["code 1234"], createdAt: new Date("2026-12-01T04:00:00Z") }];
  const Order = { find(query) { filter = query; return { select(value) { selected = value; return this; }, sort(value) { sorted = value; return this; }, cursor: () => (async function* () { yield* rows; })() }; } };
  await api.streamOrdersCsv({ Order, userId, query: request({ from_time: "09:00", to_time: "12:00" }), res: output });
  assert.equal(filter.user_id, userId);
  assert.equal(filter.createdAt.$gte.toISOString(), "2026-12-01T03:30:00.000Z");
  assert.equal(filter.createdAt.$lt.toISOString(), "2026-12-01T06:30:00.000Z");
  assert.deepEqual(Object.fromEntries(Object.entries(sorted)), { createdAt: -1, _id: -1 });
  assert.match(selected, /otp all_otps/);
  assert.match(output.text(), /ORD-1/);
  assert.match(output.text(), /"code 1234"/);
  assert.equal(output.ended, true);
});

