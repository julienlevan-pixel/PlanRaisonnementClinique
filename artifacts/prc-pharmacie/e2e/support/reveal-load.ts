// Run only inside the disposable stack created by scripts/reveal-local/start.sh.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { RealtimeClient } from "@supabase/realtime-js";
import { testServices } from "../../../../lib/prc-backend/src/test-support";
import { setTimeout as sleep } from "node:timers/promises";

const n = Number(process.env.PRC_REVEAL_USERS ?? 300);
assert(n > 0 && n <= 300 && Number.isInteger(n));
assert.match(process.env.PRC_REVEAL_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const {
  Session,
  newUser,
  completeCase,
  createReference,
  answer,
  pool,
  transport,
} = await testServices(true);
const clients: RealtimeClient[] = [];
const at = (samples: number[]) => {
  samples.sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => [
      "p" + p,
      samples[Math.ceil((samples.length * p) / 100) - 1],
    ]),
  );
};
try {
  const { session: prof } = await newUser();
  const cases = [];
  for (let i = 0; i < 2; i++) {
    const c = await prof.call("/prcs", "POST", completeCase(), 201);
    await createReference(prof, c);
    cases.push(c);
  }
  const lesson = await prof.call(
    "/teaching-sessions",
    "POST",
    {
      name: "Séance fictive",
      role: "students",
      prcIds: cases.map((c) => c.id),
    },
    201,
  );
  const path = "/teaching-sessions/" + lesson.id;
  const [current, next] = (await prof.call(path)).cases;
  const launch = "/launches/" + current.id;
  const students = Array.from({ length: n }, () => new Session());
  await Promise.all(
    students.map((s, i) =>
      s.call(path + "/join", "POST", {
        code: lesson.code,
        pseudonym: "Fictif " + i,
        joinKey: randomUUID(),
      }),
    ),
  );
  for (const action of ["present", "open"])
    await prof.call(launch + "/session", "POST", { action });
  await Promise.all(
    students.map((s) =>
      s.call("/participant/response", "PUT", {
        ...answer(cases[0]),
        launchId: current.id,
        revision: 0,
      }),
    ),
  );
  await Promise.all(
    students.map((s) =>
      s.call("/participant/submit", "POST", {
        launchId: current.id,
        expectedRevision: 1,
      }),
    ),
  );
  await prof.call(launch + "/close", "POST", {});
  await students[0].call(
    "/participant/reveal-ticket?launch=" + next.id,
    "GET",
    undefined,
    403,
  );
  await new Session().call(
    "/participant/reveal-ticket?launch=" + current.id,
    "GET",
    undefined,
    401,
  );
  let mode = "idle",
    messages = 0,
    requests = 0;
  const completed: number[] = [];
  const ids = new Set<string>();
  const failures: unknown[] = [];
  const channels = [] as ReturnType<RealtimeClient["channel"]>[];
  const tickets = await Promise.all(
    students.map((s) =>
      s.call("/participant/reveal-ticket?launch=" + current.id),
    ),
  );
  async function subscribe(i: number, topic: string, denied = false) {
    const ticket = tickets[i].ticket;
    const client = new RealtimeClient(
      ticket.url.replace(/^http/, "ws") + "/realtime/v1",
      { params: { apikey: ticket.apiKey } },
    );
    clients.push(client);
    await client.setAuth(ticket.token);
    const channel = client.channel(topic, { config: { private: true } });
    if (!denied) channels.push(channel);
    channel.on("broadcast", { event: "changed" }, async ({ payload }) => {
      try {
        assert.deepEqual(Object.keys(payload), ["id"]);
        messages++;
        ids.add(payload.id);
        if (mode !== "normal") return;
        requests++;
        const data = await students[i].call("/participant/results");
        assert.equal(data.studentReview.comparisonVisible, true);
        assert.equal(data.studentReview.comparison[0].studentTotal, n);
        assert.equal(data.score, null);
        completed.push(Date.now());
      } catch (error) {
        failures.push(error);
      }
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(Error("Subscription timeout")),
        12000,
      );
      channel.subscribe((status, err) => {
        if (status === "SUBSCRIBED" || status === "CHANNEL_ERROR") {
          clearTimeout(timeout);
          if ((status === "SUBSCRIBED") === !denied) resolve();
          else
            reject(
              Error(
                "Unexpected subscription status " +
                  status +
                  " " +
                  (err?.message ?? ""),
              ),
            );
        }
      });
    });
    if (denied) client.disconnect();
  }
  await subscribe(0, "prc:reveal:" + next.id, true);
  const grants = await pool.query(
    "SELECT has_table_privilege('prc_reveal_listener','realtime.messages','INSERT') AS can_send",
  );
  assert.equal(grants.rows[0].can_send, false);
  for (let i = 0; i < n; i += 10) {
    await Promise.all(
      students
        .slice(i, i + 10)
        .map((_, j) => subscribe(i + j, tickets[i + j].ticket.topic)),
    );
    await sleep(200);
  }
  const hidden = await Promise.all(
    students.map((s) => s.call("/participant/results")),
  );
  assert(hidden.every((r) => !r.studentReview?.comparisonVisible && !r.score));
  // Exercise ordinary SDK send as a listener and a rolled-back teacher change.
  await channels[0].send({
    type: "broadcast",
    event: "changed",
    payload: { id: randomUUID() },
  });
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query(
      "UPDATE prc_private.launches SET reveals=reveals || jsonb_build_object('diagnosticComparison',true) WHERE id=$1",
      [current.id],
    );
    await tx.query("ROLLBACK");
  } finally {
    tx.release();
  }
  await sleep(6000);
  assert.equal(messages, 0);
  assert.equal(requests, 0);
  async function commitTime() {
    return Number(
      (
        await pool.query(
          "SELECT extract(epoch FROM pg_xact_commit_timestamp(xmin))*1000 AS time FROM prc_private.launches WHERE id=$1",
          [current.id],
        )
      ).rows[0].time,
    );
  }
  mode = "normal";
  await prof.call(launch + "/discussion", "POST", { action: "comparison" });
  const commit = await commitTime();
  const until = Date.now() + 15000;
  while (completed.length < n && !failures.length && Date.now() < until)
    await sleep(20);
  assert.equal(failures.length, 0);
  assert.equal(completed.length, n);
  assert.equal(messages, n);
  assert.equal(ids.size, 1);
  const normal = at(completed.map((t) => Math.max(0, Math.round(t - commit))));
  const uniqueComparison = ids.size;
  mode = "drop";
  await prof.call(launch + "/publish", "POST", {});
  const published = await commitTime();
  const fallback = await Promise.all(
    students.map(async (s, i) => {
      await sleep(Math.max(0, published + (30000 * i) / n - Date.now()));
      await s.call("/participant/pulse");

      const result = await s.call("/participant/results");
      assert.equal(result.published, true);
      assert.equal(result.score, 13);
      return Math.round(Date.now() - published);
    }),
  );
  const output = {
    transport: "Supabase Realtime v2.78.5 on loopback",
    students: n,
    subscriptions: n,
    idleWindowMs: 6000,
    idleResultsReads: 0,
    comparisonUniqueSignals: uniqueComparison,
    comparisonDeliveries: requests,
    committedToAuthorizedResultsMs: normal,
    droppedSignalFallbackMs: at(fallback),
    errors: failures.length,
  };
  console.log(JSON.stringify(output));
  if (process.env.PRC_REVEAL_REPORT)
    await writeFile(
      process.env.PRC_REVEAL_REPORT,
      JSON.stringify(output, null, 2) + "\n",
    );
} finally {
  for (const c of clients) c.disconnect();
  await transport?.close();
  await pool.end();
}
