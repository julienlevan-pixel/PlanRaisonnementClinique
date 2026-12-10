import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { testServices } from "../test-support.js";

const n = Number(process.env.PRC_LOAD_USERS ?? 100);
assert([100, 300, 500].includes(n));
const compact = process.env.PRC_LOAD_COMPACT === "1";
const loopback = process.env.PRC_LOAD_HTTP === "1";
const caseCount = Number(process.env.PRC_LOAD_CASES ?? 2);
assert([2, 10, 20].includes(caseCount));
const { pool, transport, Session, newUser, completeCase, createReference, answer } =
  await testServices(loopback);
let sql = 0;
let postgresBytes = 0;
const clients = new WeakSet<object>();
pool.on("acquire", (client: any) => {
  if (clients.has(client)) return;
  clients.add(client);
  client.connection.stream.on("data", (chunk: Buffer) => {
    postgresBytes += chunk.length;
  });
  const query = client.query;
  client.query = function (...args: any[]) {
    sql++;
    return query.apply(this, args);
  };
});
const stages: Record<string, number[]> = {};
let errors = 0;
async function timed<T>(name: string, work: () => Promise<T>) {
  const start = performance.now();
  try {
    return await work();
  } catch (error) {
    errors++;
    throw error;
  } finally {
    (stages[name] ??= []).push(performance.now() - start);
  }
}
const students = Array.from({ length: n }, (_, i) => ({
  offsetMs: Math.floor((5000 * i) / n),
  session: new Session(),
  key: randomUUID(),
  name: "Fictif " + i,
}));
type Student = (typeof students)[number];
async function wave(fn: (student: Student) => Promise<void>) {
  const results = await Promise.allSettled(students.map(fn));
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}
try {
  const { session: teacher } = await newUser();
  const cases = [];
  for (let i = 0; i < caseCount; i++) {
    const item = await teacher.call("/prcs", "POST", completeCase(), 201);
    await createReference(teacher, item);
    cases.push(item);
  }
  const lesson = await teacher.call(
    "/teaching-sessions",
    "POST",
    {
      name: "Charge synthétique",
      role: "students",
      prcIds: cases.map((c) => c.id),
    },
    201,
  );
  const path = "/teaching-sessions/" + lesson.id;
  const launches = (await teacher.call(path)).cases;
  const join = (s: Student) =>
    s.session.call(path + "/join", "POST", {
      pseudonym: s.name,
      code: lesson.code,
      joinKey: s.key,
    });
  await wave(async (s) => {
    await timed("join", () => join(s));
  });
  let pollBytes = 0,
    pollSql = 0,
    pollCalls = 0,
    pollPostgresBytes = 0;
  for (const [i, item] of cases.entries()) {
    const launchId = launches[i].id;
    const route = "/launches/" + launchId;
    for (const action of ["present", "open"])
      await teacher.call(route + "/session", "POST", { action });
    const before = sql;
    const bytesBefore = postgresBytes;
    await wave(async (s) => {
      for (const endpoint of compact
        ? ["pulse"]
        : ["state", "teaching-session"]) {
        const value = await timed("poll", () =>
          s.session.call("/participant/" + endpoint),
        );
        pollBytes += Buffer.byteLength(JSON.stringify(value));
        pollCalls++;
      }
    });
    pollSql += sql - before;
    pollPostgresBytes += postgresBytes - bytesBefore;
    await wave(async (s) => {
      await timed("save", () =>
        s.session.call("/participant/response", "PUT", {
          ...answer(item),
          launchId,
          revision: 0,
        }),
      );
    });
    await wave(async (s) => {
      await timed("ack", () =>
        s.session.call("/participant/submit", "POST", {
          launchId,
          expectedRevision: 1,
        }),
      );
    });
    await wave(async (s) => {
      s.session = new Session();
      await timed("reconnect", () => join(s));
      const receipt = await timed("retry", () =>
        s.session.call("/participant/submit", "POST", {
          launchId,
          expectedRevision: 1,
        }),
      );
      assert.equal(receipt.state, "submitted");
    });
    assert.equal(
      (await teacher.call(route + "/choice-analysis")).submittedCount,
      n,
    );
    await teacher.call(route + "/close", "POST", {});
    const hidden = await students[0].session.call("/participant/results");
    assert.equal(hidden.studentReview.comparisonVisible, false);
    await teacher.call(route + "/discussion", "POST", { action: "comparison" });
    const revealedAt = performance.now();
    await wave(async (s) => {
      const wait = Math.max(0, revealedAt + s.offsetMs - performance.now());
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (compact) await s.session.call("/participant/pulse");
      else await s.session.call("/participant/teaching-session");
      await s.session.call("/participant/state");
      const result = await timed("revealRead", () =>
        s.session.call("/participant/results"),
      );
      assert.equal(result.score, null);
      assert.equal(result.studentReview.comparisonVisible, true);
      assert.equal(result.studentReview.comparison[0].studentTotal, n);
      (stages.revealAvailable ??= []).push(performance.now() - revealedAt);
    });
    await teacher.call(route + "/publish", "POST", {});
    await teacher.call(path + "/next", "POST", { expectedPosition: i });
  }
  const totals = (
    await pool.query(
      "SELECT count(*)::int AS copies,count(DISTINCT participant_id)::int AS unique,count(*) FILTER(WHERE state='submitted')::int AS submitted FROM prc_private.responses WHERE launch_id=ANY($1::uuid[])",
      [launches.map((l: any) => l.id)],
    )
  ).rows[0];
  assert.deepEqual(totals, { copies: caseCount * n, unique: caseCount * n, submitted: caseCount * n });
  const finalReads = await Promise.allSettled(
    students.map(async (s) => {
      const { report } = await timed("finalReport", () =>
        s.session.call("/participant/teaching-session"),
      );
      assert.equal(report.own.score, 13 * caseCount);
      assert.equal(report.members, undefined);
    }),
  );
  const finalFailures = finalReads.filter(
    (r) => r.status === "rejected",
  ).length;
  const quantiles = Object.fromEntries(
    Object.entries(stages).map(([name, v]) => {
      v.sort((a, b) => a - b);
      return [
        name,
        Object.fromEntries(
          [50, 95, 99].map((p) => [
            "p" + p,
            Number(v[Math.ceil((v.length * p) / 100) - 1].toFixed(2)),
          ]),
        ),
      ];
    }),
  );
  const report = {
    n,
    compact,
    loopback,
    errors,
    finalFailures,
    totals,
    pollBytes,
    pollSql,
    pollCalls,
    pollPostgresBytes,
    runtime: {
      node: process.version,
      postgres: (await pool.query("SHOW server_version")).rows[0]
        .server_version,
      poolMax: pool.options.max,
      cases: cases.length,
      intervalMs: 5000,
    },
    latencyMs: quantiles,
  };
  await mkdir(".local/lesson", { recursive: true });
  const suffix = (loopback ? "-http" : "") + (caseCount !== 2 ? "-cases" + caseCount : "");
  await writeFile(
    ".local/lesson/" + (compact ? "after" : "before") + "-" + n + suffix + ".json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(report);
  assert.equal(
    finalFailures,
    0,
    "Final report failures, see saved measurements.",
  );
} finally {
  await transport?.close();
  await pool.end();
}
