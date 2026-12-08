const assert = require("node:assert/strict");
const { test, mock } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { createUsage, routingBalanceScore } = require("../lib/usage");

const keys = [{ id: 1 }, { id: 2 }];

function calendarUsage() {
  return createUsage({
    prep: () => ({ all: () => [] }),
    log: () => {}, dbg: () => {}, maskKey: (key) => key,
    LOG_BODY_MAX_BYTES: 1024, MAX_LOG_ENTRIES: 1000,
  });
}

test("reports a perfect routing balance when each key has equal model usage", () => {
  assert.equal(routingBalanceScore([
    { model: "flash", key_id: 1, today: 5 },
    { model: "flash", key_id: 2, today: 5 },
  ], keys), 100);
});

test("reports zero when one key handles all requests for a model", () => {
  assert.equal(routingBalanceScore([
    { model: "flash", key_id: 1, today: 10 },
  ], keys), 0);
});

test("treats the best possible low-volume distribution as balanced", () => {
  assert.equal(routingBalanceScore([
    { model: "flash", key_id: 1, today: 1 },
  ], keys), 100);
  assert.equal(routingBalanceScore([
    { model: "flash", key_id: 1, today: 2 },
    { model: "flash", key_id: 2, today: 1 },
  ], keys), 100);
  assert.equal(routingBalanceScore([
    { model: "flash", key_id: 1, today: 3 },
  ], [{ id: 1 }, { id: 2 }, { id: 3 }]), 0);
});


test("fills unused keys with zeroes and weights models by request volume", () => {
  assert.equal(routingBalanceScore([
    { model: "balanced", key_id: 1, today: 5 },
    { model: "balanced", key_id: 2, today: 5 },
    { model: "concentrated", key_id: 1, today: 10 },
  ], keys), 50);
});

test("returns no score before any multi-key traffic exists", () => {
  assert.equal(routingBalanceScore([], keys), null);
  assert.equal(routingBalanceScore([], [{ id: 1 }]), 100);
  assert.equal(routingBalanceScore([], []), null);
});

test("masks known secrets before truncating request, response, and event payloads", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE api_keys (api_key TEXT);
    CREATE TABLE client_keys (key_text TEXT);
    CREATE TABLE request_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER, model TEXT,
      key_id INTEGER, key_label TEXT, key_masked TEXT, status INTEGER, outcome TEXT,
      error_code TEXT, attempt INTEGER, trace_id TEXT, events TEXT, request_body TEXT, response_body TEXT
    );
    INSERT INTO api_keys VALUES ('ALPHA123456789');
  `);
  const usage = createUsage({
    prep: (sql) => db.prepare(sql), log: () => {}, dbg: () => {},
    maskKey: (key) => `${key.slice(0, 6)}...`, LOG_BODY_MAX_BYTES: 10, MAX_LOG_ENTRIES: 1000,
  });
  usage.invalidateSecretMaskCache();
  usage.recordLog({
    model: "masking-test", outcome: "failed", traceId: "trace", attempt: 1,
    requestBody: "xALPHA123456789", responseBody: "xALPHA123456789",
    events: [{ type: "test", detail: "xALPHA123456789" }],
  });
  const row = db.prepare("SELECT events, request_body, response_body FROM request_logs ORDER BY id DESC LIMIT 1").get();
  for (const value of [row.events, row.request_body, row.response_body]) {
    assert.equal(value.includes("ALPHA123"), false, value);
  }
  db.close();
});

test("maskSecrets handles short, overlapping, and empty legacy secrets without leaking replacements", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE api_keys (api_key TEXT);
    CREATE TABLE client_keys (key_text TEXT);
    CREATE TABLE request_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER, model TEXT,
      key_id INTEGER, key_label TEXT, key_masked TEXT, status INTEGER, outcome TEXT,
      error_code TEXT, attempt INTEGER, trace_id TEXT, events TEXT, request_body TEXT, response_body TEXT
    );
    INSERT INTO api_keys VALUES ('abcd');
    INSERT INTO api_keys VALUES ('abcde');
    INSERT INTO api_keys VALUES ('ABCDEFGHIJ');
    INSERT INTO api_keys VALUES ('ABCDEFGHIJKLMNOP');
    INSERT INTO api_keys VALUES ('');
    INSERT INTO client_keys VALUES ('');
    INSERT INTO client_keys VALUES (NULL);
  `);
  const usage = createUsage({
    prep: (sql) => db.prepare(sql), log: () => {}, dbg: () => {},
    maskKey: (key) => `${key.slice(0, 6)}...`, LOG_BODY_MAX_BYTES: 1024, MAX_LOG_ENTRIES: 1000,
  });
  usage.invalidateSecretMaskCache();
  usage.recordLog({
    model: "masking-overlap-test", outcome: "failed", traceId: "trace", attempt: 1,
    requestBody: "abcde abcd ABCDEFGHIJKLMNOP ABCDEFGHIJ",
    responseBody: "abcde ABCDEFGHIJKLMNOP",
    errorCode: "abcd",
    events: [{ type: "test", detail: "abcde ABCDEFGHIJKLMNOP" }],
  });
  const row = db.prepare("SELECT events, request_body, response_body, error_code FROM request_logs ORDER BY id DESC LIMIT 1").get();
  for (const secret of ["abcd", "abcde", "ABCDEFGHIJ", "ABCDEFGHIJKLMNOP"]) {
    assert.equal(row.request_body.includes(secret), false, `request_body contains ${secret}`);
    assert.equal(row.response_body.includes(secret), false, `response_body contains ${secret}`);
    assert.equal(row.events.includes(secret), false, `events contains ${secret}`);
    assert.equal(row.error_code.includes(secret), false, `error_code contains ${secret}`);
  }
  assert.equal(row.request_body.includes("abcd..."), false);
  db.close();
});

test("keeps error logs for 7 days but trims success logs after 3 days", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE model_key_state (model TEXT, key_id INTEGER, cooldown_until INTEGER);
    CREATE TABLE request_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER, model TEXT, outcome TEXT);
  `);
  const usage = createUsage({
    prep: (sql) => db.prepare(sql),
    log: () => {},
    dbg: () => {},
    maskKey: (key) => key,
    LOG_BODY_MAX_BYTES: 1024,
    MAX_LOG_ENTRIES: 1000,
  });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const insert = db.prepare("INSERT INTO request_logs (created_at,model,outcome) VALUES (?,?,?)");
  insert.run(now - 4 * day, "old-success", "success");
  insert.run(now - 2 * day, "new-success", "success");
  insert.run(now - 5 * day, "old-failed", "failed");
  insert.run(now - 5 * day, "old-rejected", "rejected");
  insert.run(now - 8 * day, "aged-failed", "failed");
  insert.run(now - 8 * day, "aged-success", "success");
  usage.sweepDailyReset();
  const remaining = db.prepare("SELECT model FROM request_logs ORDER BY model").all().map((row) => row.model);
  assert.deepEqual(remaining, ["new-success", "old-failed", "old-rejected"]);
  db.close();
});

test("finds Pacific local midnight on DST transition days", () => {
  const usage = calendarUsage();
  assert.equal(new Date(usage.pacificDateStart("2026-03-08")).toISOString(), "2026-03-08T08:00:00.000Z");
  assert.equal(new Date(usage.pacificDateEnd("2026-03-07")).toISOString(), "2026-03-08T08:00:00.000Z");
  assert.equal(new Date(usage.pacificDateStart("2026-11-01")).toISOString(), "2026-11-01T07:00:00.000Z");
  assert.equal(new Date(usage.pacificDateEnd("2026-10-31")).toISOString(), "2026-11-01T07:00:00.000Z");
});

test("uses half-open Pacific calendar ranges at midnight boundaries", () => {
  const usage = calendarUsage();
  const start = usage.pacificDateStart("2026-03-08");
  const end = usage.pacificDateEnd("2026-03-08");
  assert.equal(end - start, 23 * 60 * 60 * 1000); // spring-forward day
  for (const [at, included] of [[start - 1, false], [start, true], [start + 1, true], [end - 1, true], [end, false], [end + 1, false]]) {
    assert.equal(at >= start && at < end, included);
  }

  const fallStart = usage.pacificDateStart("2026-11-01");
  const fallEnd = usage.pacificDateEnd("2026-11-01");
  assert.equal(fallEnd - fallStart, 25 * 60 * 60 * 1000);
});

test("monthly ranges start and end at Pacific midnight on DST months", () => {
  const usage = calendarUsage();
  const [marchStart, marchEnd] = usage.pacificMonthRange("2026-03");
  assert.equal(new Date(marchStart).toISOString(), "2026-03-01T08:00:00.000Z");
  assert.equal(new Date(marchEnd).toISOString(), "2026-04-01T07:00:00.000Z");
  const [novemberStart, novemberEnd] = usage.pacificMonthRange("2026-11");
  assert.equal(new Date(novemberStart).toISOString(), "2026-11-01T07:00:00.000Z");
  assert.equal(new Date(novemberEnd).toISOString(), "2026-12-01T08:00:00.000Z");
});

test("nextPacificReset targets the next Pacific midnight across DST", () => {
  const usage = calendarUsage();
  for (const [date, expectedDate] of [["2026-03-07", "2026-03-08"], ["2026-03-08", "2026-03-09"], ["2026-10-31", "2026-11-01"], ["2026-11-01", "2026-11-02"]]) {
    const start = usage.pacificDateStart(date);
    assert.equal(usage.nextPacificReset(start + 60 * 60 * 1000), usage.pacificDateStart(expectedDate), date);
  }
});

test("days-ago ranges subtract Pacific calendar days rather than fixed 24-hour periods", () => {
  const usage = calendarUsage();
  for (const [today, expectedYesterday] of [["2026-03-09", "2026-03-08"], ["2026-03-08", "2026-03-07"], ["2026-11-02", "2026-11-01"], ["2026-11-01", "2026-10-31"]]) {
    const currentDay = usage.pacificDateStart(today);
    mock.timers.enable({ now: currentDay + 60 * 60 * 1000 });
    try { assert.equal(usage.laDayStartUtcOfDaysAgo(1), usage.pacificDateStart(expectedYesterday), today); }
    finally { mock.timers.reset(); }
  }
});
