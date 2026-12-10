import { createRequire } from "node:module";
import { test, expect } from "@playwright/test";
test.skip(
  process.env.PRC_E2E_REAL_DATABASE !== "1",
  "Requires disposable local PostgreSQL.",
);
test("editor and organization real PostgreSQL regression", async ({
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120000);
  if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1")
    throw Error("Local only");
  const owner = await browser.newContext({ baseURL }),
    guest = await browser.newContext({ baseURL });
  try {
    const page = await owner.newPage(),
      student = await guest.newPage();
    await page.clock.install();
    await page.goto("/login");
    await page
      .getByLabel("Identifiant", { exact: true })
      .fill(process.env.PRC_E2E_ADMIN_USERNAME!);
    await page
      .getByLabel("Mot de passe", { exact: true })
      .fill(process.env.PRC_E2E_ADMIN_PASSWORD!);
    await page
      .getByRole("button", { name: "Se connecter", exact: true })
      .click();
    await page
      .getByLabel("Mot de passe actuel", { exact: true })
      .fill(process.env.PRC_E2E_ADMIN_PASSWORD!);
    await page
      .getByLabel("Nouveau mot de passe (12 caractères minimum)", {
        exact: true,
      })
      .fill("Synthetic-updated-password-2026");
    await page
      .getByRole("button", { name: "Mettre à jour", exact: true })
      .click();
    await expect(
      page.getByText("Modification du mot de passe requise", { exact: true }),
    ).toHaveCount(0);
    async function api(path: string, data?: unknown, method = "POST") {
      const r = await page.request.fetch("/api" + path, {
        method,
        headers: { origin: baseURL! },
        ...(data === undefined ? {} : { data }),
      });
      return { status: r.status(), data: await r.json() };
    }
    await page.goto("/prc/new");
    await expect(page.locator("#prc-diagnostics textarea")).toHaveCount(4);
    await expect(
      page.locator(
        ".editor-workflow-actions,.trial-banner,.demo-student-sessions,.editor-history",
      ),
    ).toHaveCount(0);
    await expect(
      page.getByRole("link", {
        name: "Préparer une séance avec ce PRC",
        exact: true,
      }),
    ).toHaveCount(0);
    await page
      .getByLabel("Nom du PRC", { exact: true })
      .fill("Cas fictif pour organisation");
    await page
      .getByRole("button", { name: "Enregistrer", exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp("/prc/[0-9a-f-]+$"));
    await expect(page.locator(".editor-workflow-actions")).toHaveCount(0);
    const sample = await (await page.request.get("/api/demo-case")).json();
    const doc = await api("/prcs", {
      name: "Toux",
      scenario: sample.scenario,
      diagnostics: ["A", "B", "C", "D"],
      observations: Array.from({ length: 20 }, (_, i) => ({
        text: "Observation fictive " + i,
        position: i,
      })),
    });
    expect(doc.status).toBe(201);
    const localDatabase = process.env.PRC_TEST_DATABASE_URL;
    if (!localDatabase) throw Error("Disposable local database required");
    const fixtureUrl = new URL(localDatabase);
    const fixtureHost =
      fixtureUrl.searchParams.get("host") || fixtureUrl.hostname;
    if (
      !fixtureUrl.pathname.startsWith("/prc_browser_") ||
      !(
        fixtureHost.startsWith("/") ||
        ["localhost", "127.0.0.1", "::1", "[::1]"].includes(fixtureHost)
      )
    )
      throw Error("Disposable local database required");
    const { Pool } = createRequire(
      new URL("../../../lib/db/package.json", import.meta.url),
    )("pg");
    const fixturePool = new Pool({ connectionString: localDatabase });
    try {
      await fixturePool.query(
        "UPDATE prc_private.prcs SET is_demo=true WHERE id=$1",
        [doc.data.id],
      );
    } finally {
      await fixturePool.end();
    }
    const beforeCorrection = (
      await api("/teaching-sessions/options", undefined, "GET")
    ).data.find((c: any) => c.id === doc.data.id);
    expect(beforeCorrection.ready).toBe(true);
    expect(beforeCorrection.corrected).toBe(false);
    await page.goto("/prc/" + doc.data.id);
    await expect(
      page.getByRole("textbox", { name: "Scénario clinique", exact: true }),
    ).toHaveValue(sample.scenario);
    await expect(
      page.locator(".editor-workflow-actions,.demo-student-sessions"),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("toux-editeur.png"),
      fullPage: true,
    });

    const panel = await api("/prcs/" + doc.data.id + "/launches", {
      role: "panel",
    });
    expect(panel.status).toBe(201);
    await page.goto("/activity/" + panel.data.id);
    await expect(
      page.getByRole("region", { name: "Accès au panel", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".access-card")).toHaveCount(0);
    await expect(
      page.getByRole("region", {
        name: "Tester l’accès participant",
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(page.locator(".professor-journey")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Copier le lien", exact: true }),
    ).toBeVisible();
    await page.getByText("Invitation individuelle", { exact: true }).click();
    await page
      .getByLabel("Nom de l’invitation", { exact: true })
      .fill("Expert fictif invité");
    await page
      .getByRole("button", { name: "Créer une invitation", exact: true })
      .click();
    await expect(page.locator(".invitation-banner a")).toBeVisible();
    await expect(page.locator(".invitation-banner svg title")).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("panel-simplifie.png"),
      fullPage: true,
    });

    const panelPath = "/launches/" + panel.data.id + "/panel-results";
    const prelim = page.getByRole("region", {
      name: "Résultats provisoires du panel",
      exact: true,
    });
    await expect(prelim).toBeVisible();
    expect((await api(panelPath, undefined, "GET")).data.totalSubmissions).toBe(
      0,
    );
    const anonymous = await browser.newContext({ baseURL });
    expect((await anonymous.request.get("/api" + panelPath)).status()).toBe(
      401,
    );
    await anonymous.close();
    expect(
      (
        await api("/teachers", {
          username: "foreign-preliminary",
          password: "Initial-foreign-2026",
        })
      ).status,
    ).toBe(201);
    const foreign = await browser.newContext({ baseURL });
    expect(
      (
        await foreign.request.post("/api/auth/login", {
          headers: { origin: baseURL! },
          data: {
            username: "foreign-preliminary",
            password: "Initial-foreign-2026",
          },
        })
      ).ok(),
    ).toBeTruthy();
    expect(
      (
        await foreign.request.post("/api/auth/change-password", {
          headers: { origin: baseURL! },
          data: {
            currentPassword: "Initial-foreign-2026",
            newPassword: "Updated-foreign-2026",
          },
        })
      ).ok(),
    ).toBeTruthy();
    expect((await foreign.request.get("/api" + panelPath)).status()).toBe(404);
    const foreignOptions = await (
      await foreign.request.get("/api/teaching-sessions/options")
    ).json();
    expect(foreignOptions.some((c: any) => c.id === doc.data.id)).toBe(false);
    await foreign.close();
    await page.reload();
    await expect(prelim.locator(".aggregate-denominators b")).toHaveText("0");
    let pollingReads = 0;
    page.on("request", (request) => {
      if (
        request.method() === "GET" &&
        request
          .url()
          .includes("/api/launches/" + panel.data.id + "?includePanel=1")
      )
        pollingReads++;
    });
    let r = await student.request.post(
      "/api/launches/" + panel.data.id + "/join",
      {
        headers: { origin: baseURL },
        data: {
          pseudonym: "Expert fictif",
          code: panel.data.code,
          joinKey: crypto.randomUUID(),
        },
      },
    );
    expect(r.ok()).toBeTruthy();
    expect((await student.request.get("/api" + panelPath)).status()).toBe(409);
    await student.goto("/participant");
    await expect(
      student.getByText(/commencez par les données en faveur/).first(),
    ).toBeVisible();
    await expect(
      student.getByText(/réduisent la probabilité/).first(),
    ).toBeVisible();
    await expect(
      student.getByRole("region", {
        name: "Votre progression dans le cas",
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      student.getByRole("button", { name: "Revoir le cas", exact: true }),
    ).toHaveCount(0);
    await expect(
      student.getByText(/commencez par les données en faveur/),
    ).toHaveCount(1);
    await expect(student.locator(".scenario-card .instructions")).toHaveCount(
      0,
    );
    await expect(
      student
        .locator(".scenario-card")
        .locator("..")
        .locator("section")
        .first(),
    ).toHaveClass("scenario-card");
    await student.screenshot({
      path: testInfo.outputPath("expert-situation-clinique.png"),
      fullPage: true,
    });
    await student
      .getByRole("button", { name: "Transmettre", exact: true })
      .click();
    await expect(student.locator(".participant-validation")).toBeVisible();
    await student
      .getByLabel("Impression clinique", { exact: true })
      .selectOption(doc.data.diagnostics[0].id);
    await student
      .getByLabel("Impression clinique alternative", { exact: true })
      .selectOption(doc.data.diagnostics[1].id);
    for (let i = 0; i < 5; i++) {
      await student
        .getByTestId("choice-main-positive-" + doc.data.observations[i].id)
        .click();
      await student
        .getByTestId(
          "choice-alternative-negative-" + doc.data.observations[i + 5].id,
        )
        .click();
    }
    for (const group of await student.getByRole("radiogroup").all())
      await group.getByRole("radio", { name: /^1/ }).click();
    await expect(student.locator(".participant-save-state")).toContainText(
      "Enregistré par le serveur",
    );
    expect((await api(panelPath, undefined, "GET")).data.totalSubmissions).toBe(
      0,
    );
    await student
      .getByRole("button", { name: "Transmettre", exact: true })
      .click();
    await expect(student).toHaveURL(new RegExp("/participant/results$"));
    await expect(
      student.getByText("Merci pour votre contribution.", { exact: true }),
    ).toBeVisible();
    await expect(
      student.getByText(/Les experts ne reçoivent pas de note/),
    ).toHaveCount(0);
    await expect(
      student.getByText(/Votre soumission définitive est enregistrée/),
    ).toHaveCount(0);
    await expect(
      student.getByRole("dialog", {
        name: "Vérifier ma réponse avant transmission",
        exact: true,
      }),
    ).toHaveCount(0);
    await student.reload();
    await expect(
      student.getByText("Merci pour votre contribution.", { exact: true }),
    ).toBeVisible();
    const receipt = await (
      await student.request.get("/api/participant/response")
    ).json();
    expect(receipt.response.state).toBe("submitted");
    const aggregate = (await api(panelPath, undefined, "GET")).data;
    expect(aggregate.totalSubmissions).toBe(1);
    expect(aggregate.diagnostics[0].mainCount).toBe(1);
    expect(
      aggregate.distributions.find(
        (d: any) =>
          d.role === "main" && d.diagnosticId === doc.data.diagnostics[0].id,
      ).observations[0].positive,
    ).toBe(1);
    expect(JSON.stringify(aggregate)).not.toContain("Expert fictif");
    expect(JSON.stringify(aggregate)).not.toContain("participant_id");
    expect(pollingReads).toBe(0);
    await page.clock.fastForward(60000);
    await expect(prelim.locator(".aggregate-denominators b")).toHaveText("1", {
      timeout: 12000,
    });
    expect(pollingReads).toBe(1);
    const combined = (
      await api(
        "/launches/" + panel.data.id + "?includePanel=1",
        undefined,
        "GET",
      )
    ).data;
    expect(combined.submissionCount).toBe(1);
    expect(combined.panelPreview.totalSubmissions).toBe(1);
    expect((await student.request.get("/api" + panelPath)).status()).toBe(409);
    const privateResult = await (
      await student.request.get("/api/participant/results")
    ).json();
    expect(privateResult.expertPanel).toBeUndefined();
    const projection = (
      await api("/launches/" + panel.data.id + "/projection", undefined, "GET")
    ).data;
    expect(projection.panel).toEqual({});
    await page.screenshot({
      path: testInfo.outputPath("panel-resultats-provisoires.png"),
      fullPage: true,
    });
    for (const [route, data] of [
      ["close", {}],
      ["reference/generate", { minimumPanelSize: 1 }],
      ["reference/validate", { explanation: "Fictif" }],
    ] as const)
      expect(
        (await api("/launches/" + panel.data.id + "/" + route, data)).status,
      ).toBe(200);
    const correctedSample = (
      await api("/teaching-sessions/options", undefined, "GET")
    ).data.find((c: any) => c.id === doc.data.id);
    expect(correctedSample.corrected).toBe(true);
    await page.goto("/seances?new=1");
    await expect(page.locator(".teaching-session-list")).toHaveCount(0);
    await page
      .getByLabel("Nom de la séance", { exact: true })
      .fill("Séance à supprimer");
    await page.getByRole("checkbox", { name: /Toux/ }).check();
    await page
      .getByLabel("Code de la séance (facultatif)", { exact: true })
      .fill("abc123");
    await page
      .getByRole("button", { name: "Vérifier la séance", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Créer la séance (1 cas)", exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp("/seances/[0-9a-f-]+$"));
    const id = new URL(page.url()).pathname.split("/").pop();
    const input = {
      name: "Collision fictive",
      role: "students",
      prcIds: [doc.data.id],
      code: "ABC123",
    };
    expect((await api("/teaching-sessions", input)).status).toBe(409);
    expect(
      (await api("/teaching-sessions", { ...input, code: "12" })).status,
    ).toBe(400);
    expect(
      (await api("/teaching-sessions", { ...input, code: "1234567" })).status,
    ).toBe(400);
    const fresh = await browser.newContext({ baseURL });
    const learner = await fresh.newPage();
    await learner.goto("/join/abc123");
    await learner.getByLabel(/^Votre nom/).fill("Étudiant fictif");
    await learner
      .getByRole("button", { name: "Rejoindre la séance", exact: true })
      .click();
    await expect(learner).toHaveURL(new RegExp("/participant$"));
    expect(
      (
        await learner.request.delete("/api/teaching-sessions/" + id, {
          headers: { origin: baseURL },
          data: { confirm: true },
        })
      ).status(),
    ).toBe(401);
    await page
      .getByRole("button", { name: "Présenter le cas", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Ouvrir les réponses", exact: true })
      .click();
    await expect(
      learner.getByText(/commencez par les données en faveur/).first(),
    ).toBeVisible({ timeout: 12000 });
    await expect(
      learner.getByText(/orientent vers un autre diagnostic/).first(),
    ).toBeVisible();
    await learner
      .getByLabel("Impression clinique", { exact: true })
      .selectOption(doc.data.diagnostics[0].id);
    await learner
      .getByLabel("Impression clinique alternative", { exact: true })
      .selectOption(doc.data.diagnostics[1].id);
    for (let i = 0; i < 5; i++) {
      await learner
        .getByTestId("choice-main-positive-" + doc.data.observations[i].id)
        .click();
      await learner
        .getByTestId(
          "choice-alternative-negative-" + doc.data.observations[i + 5].id,
        )
        .click();
    }
    await learner
      .getByRole("button", { name: "Vérifier et transmettre", exact: true })
      .click();
    const reviewDialog = learner.getByRole("dialog", {
      name: "Vérifier ma réponse avant transmission",
      exact: true,
    });
    await expect(reviewDialog).toBeVisible();
    await reviewDialog
      .getByRole("button", { name: "Transmettre définitivement", exact: true })
      .click();
    await expect(learner).toHaveURL(new RegExp("/participant/results$"));
    await expect(
      learner.getByText(/Votre soumission définitive est enregistrée/),
    ).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await page
      .getByRole("button", { name: "Supprimer la séance", exact: true })
      .click();
    await expect(page).toHaveURL("/seances");
    expect(
      (await api("/teaching-sessions/" + id, undefined, "GET")).status,
    ).toBe(404);
    expect((await api("/prcs/" + doc.data.id, undefined, "GET")).status).toBe(
      200,
    );
    expect((await api("/demo", {})).status).toBe(410);
    await learner.goto("/");
    await expect(
      learner.getByRole("heading", {
        name: "Présentation du cas — Toux",
        exact: true,
      }),
    ).toBeVisible();
    const scenario = await (await learner.request.get("/api/demo-case")).json();
    expect(scenario.scenario.split("\n\n")).toHaveLength(6);
    expect(scenario.scenario.indexOf("auscultation")).toBeLessThan(
      scenario.scenario.indexOf("ramipril"),
    );
    await expect(
      learner.getByText("Découvrir l’exemple « Toux »", { exact: true }),
    ).toHaveCount(0);
    await learner.screenshot({
      path: testInfo.outputPath("toux-accueil.png"),
      fullPage: true,
    });
    await fresh.close();
  } finally {
    await owner.close();
    await guest.close();
  }
});
