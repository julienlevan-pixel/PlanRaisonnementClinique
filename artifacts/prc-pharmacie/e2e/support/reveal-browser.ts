import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { testServices } from "../../../../lib/prc-backend/src/test-support";
const origin = "http://127.0.0.1:4497";
assert.match(process.env.PRC_REVEAL_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const {
  Session,
  newUser,
  completeCase,
  createReference,
  answer,
  pool,
  transport,
} = await testServices(true, origin);
const root = fileURLToPath(new URL("../../", import.meta.url));
process.env.PRC_DEV_API_TARGET = transport!.origin;
process.env.PORT = "4497";
process.env.BASE_PATH = "/";
const vite = await createServer({
  root,
  configFile: root + "/vite.config.ts",
  server: { host: "127.0.0.1", port: 4497, strictPort: true },
});
const browser = await chromium.launch({
  executablePath:
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "/usr/bin/chromium",
});
try {
  await vite.listen();
  const { session: teacher } = await newUser();
  const c = await teacher.call("/prcs", "POST", completeCase(), 201);
  await createReference(teacher, c);
  const lesson = await teacher.call(
    "/teaching-sessions",
    "POST",
    { name: "Cours fictif navigateur", role: "students", prcIds: [c.id] },
    201,
  );
  const path = "/teaching-sessions/" + lesson.id;
  const current = (await teacher.call(path)).cases[0];
  const launch = "/launches/" + current.id,
    learner = new Session();
  await learner.call(path + "/join", "POST", {
    code: lesson.code,
    pseudonym: "Fictif",
    joinKey: randomUUID(),
  });
  for (const action of ["present", "open"])
    await teacher.call(launch + "/session", "POST", { action });
  await learner.call("/participant/response", "PUT", {
    ...answer(c),
    launchId: current.id,
    revision: 0,
  });
  await learner.call("/participant/submit", "POST", {
    launchId: current.id,
    expectedRevision: 1,
  });
  await teacher.call(launch + "/close", "POST", {});
  const open = async (session: InstanceType<typeof Session>) => {
    const context = await browser.newContext({ baseURL: origin });
    await context.addCookies(
      session.cookie.split("; ").map((cookie) => {
        const i = cookie.indexOf("=");
        return {
          url: origin,
          name: cookie.slice(0, i),
          value: cookie.slice(i + 1),
        };
      }),
    );
    return context.newPage();
  };
  const prof = await open(teacher),
    student = await open(learner);
  // Fault injection at the browser socket boundary. Forward the real server's
  // frames, duplicate the comparison, and omit one subsequent correction.
  let drop = false,
    dropped = 0,
    duplicated = 0;
  await student.routeWebSocket("**/realtime/v1/websocket*", (socket) => {
    const peer = socket.connectToServer();
    peer.onMessage((frame) => {
      const content = frame.toString();
      if (content.includes("changed") && content.includes("id")) {
        if (drop) {
          dropped++;
          return;
        }
        if (!duplicated) {
          duplicated++;
          socket.send(frame);
        }
      }
      socket.send(frame);
    });
  });
  const counts: Record<string, number> = {};
  student.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith("/api/")) counts[p] = (counts[p] ?? 0) + 1;
  });
  await Promise.all([
    prof.goto("/seances/" + lesson.id),
    student.goto("/participant/results"),
  ]);
  await expect
    .poll(() => counts["/api/participant/results"] ?? 0, { timeout: 15000 })
    .toBeGreaterThanOrEqual(2);
  const graph = student.getByRole("region", {
    name: "Comparaison des impressions cliniques",
    exact: true,
  });
  await expect(graph).toHaveCount(0);
  const before = { ...counts };
  await student.waitForTimeout(6200);
  for (const route of [
    "/api/participant/results",
    "/api/participant/pulse",
    "/api/participant/state",
  ])
    assert.equal(
      counts[route],
      before[route],
      "Unexpected idle poll: " + route,
    );
  const click = prof.getByRole("button", {
    name: "Afficher la comparaison des impressions cliniques",
    exact: true,
  });
  const commit = prof.waitForResponse(
    (r) => r.url().endsWith("/discussion") && r.request().method() === "POST",
  );
  await click.click();
  assert((await commit).ok());
  await expect(graph).toBeVisible({ timeout: 10000 });
  assert.equal(
    counts["/api/participant/results"] - before["/api/participant/results"],
    1,
  );
  const committed = Number(
    (
      await pool.query(
        "SELECT extract(epoch FROM pg_xact_commit_timestamp(xmin))*1000 AS t FROM prc_private.launches WHERE id=$1",
        [current.id],
      )
    ).rows[0].t,
  );
  const visibleMs = Math.round(Date.now() - committed);
  assert.equal(duplicated, 1);
  drop = true;
  await prof.getByLabel("Impression clinique à corriger").selectOption(c.diagnostics[0].id);
  const correction = String(c.diagnostics[0].label);
  const clickedAt = Date.now();
  await prof
    .getByRole("button", {
      name: "Afficher le corrigé : " + correction,
      exact: true,
    })
    .click();
  await expect(
    student.getByRole("article", {
      name: "Corrigé " + correction,
      exact: true,
    }),
  ).toBeVisible({ timeout: 37000 });
  assert.equal(dropped, 1);
  const recoveredCorrectionMs = Date.now() - clickedAt;
  drop = false;
  await student.context().setOffline(true);
  await prof
    .getByRole("button", { name: "Publier les résultats", exact: true })
    .click();
  await student.context().setOffline(false);
  await expect(
    student.getByRole("heading", { name: "Votre résultat", exact: true }),
  ).toBeVisible({ timeout: 12000 });
  const report = {
    transport: "real local Realtime + Chromium",
    idleMs: 6200,
    idleStateReads: 0,
    idleResultsReads: 0,
    revealResultReads: 1,
    commitToVisibleUpperBoundMs: visibleMs,
    recoveredPublication: true,
    duplicated,
    dropped,
    recoveredCorrectionMs,
  };
  console.log(JSON.stringify(report));
  if (process.env.PRC_REVEAL_REPORT)
    await writeFile(
      process.env.PRC_REVEAL_REPORT,
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  await browser.close();
  await vite.close();
  await transport?.close();
  await pool.end();
}
