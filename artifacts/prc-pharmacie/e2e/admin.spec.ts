import { expect, test } from "@playwright/test";

test("administrator creates, resets, disables and reactivates a teacher", async ({
  page,
}) => {
  const admin = {
    id: "admin-test",
    username: "admin-test",
    role: "admin",
    active: true,
    mustChangePassword: false,
    createdAt: "2026-01-01T00:00:00Z",
  };
  const teachers: any[] = [admin];
  const updates: any[] = [];
  let temporaryPassword: string | undefined;
  await page.route("**/api/auth/me", (r) =>
    r.fulfill({ json: { user: admin } }),
  );
  await page.route("**/api/teachers", async (r) => {
    if (r.request().method() === "POST") {
      const { username, password } = r.request().postDataJSON();
      temporaryPassword = password;
      const teacher = {
        ...admin,
        id: "teacher-test",
        username,
        role: "teacher",
        mustChangePassword: true,
        hasTemporaryPassword: true,
      };
      teachers.push(teacher);
      await r.fulfill({ status: 201, json: teacher });
    } else await r.fulfill({ json: teachers });
  });
  await page.route("**/api/teachers/teacher-test", async (r) => {
    const change = r.request().postDataJSON();
    if (change.password) temporaryPassword = change.password;
    updates.push(change);
    const teacher = teachers.find((t) => t.id === "teacher-test");
    if (change.active !== undefined) teacher.active = change.active;
    await r.fulfill({ json: teacher });
  });
  await page.route("**/api/teachers/teacher-test/temporary-password", (r) =>
    r.fulfill({ json: { password: temporaryPassword } }),
  );
  await page.goto("/admin");
  await page.getByLabel("Identifiant", { exact: true }).fill("teacher-test");
  await page
    .getByLabel("Mot de passe provisoire (12 caractères minimum)", {
      exact: true,
    })
    .fill("initial-test-only-password");
  await page.getByRole("button", { name: "Créer le compte" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Compte enseignant créé",
  );
  const row = page.locator(".teacher-row").filter({ hasText: "teacher-test" });
  await page.reload();
  await expect(row.getByText("initial-test-only-password")).toHaveCount(0);
  await row.getByRole("button", { name: "Afficher le mot de passe provisoire" }).click();
  await expect(row.getByText("initial-test-only-password")).toBeVisible();
  await row.getByRole("button", { name: "Masquer le mot de passe provisoire" }).click();
  await expect(row.getByText("initial-test-only-password")).toHaveCount(0);
  await row.getByRole("button", { name: "Réinitialiser" }).click();
  await page
    .getByLabel("Nouveau mot de passe provisoire", { exact: true })
    .fill("reset-test-only-password");
  await page
    .getByRole("button", { name: "Confirmer la réinitialisation" })
    .click();
  await expect(page.getByRole("status")).toContainText("anciennes sessions");
  expect(updates[0].password).toBe("reset-test-only-password");
  await row.getByRole("button", { name: "Afficher le mot de passe provisoire" }).click();
  await expect(row.getByText("reset-test-only-password")).toBeVisible();
  temporaryPassword = undefined;
  const teacher = teachers.find((t) => t.id === "teacher-test");
  teacher.mustChangePassword = false;
  teacher.hasTemporaryPassword = false;
  await page.reload();
  await expect(row.getByText("teacher-test", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Afficher le mot de passe provisoire" })).toHaveCount(0);
  await row.getByRole("button", { name: "Désactiver" }).click();
  await expect(row.getByRole("button", { name: "Réactiver" })).toBeVisible();
  await row.getByRole("button", { name: "Réactiver" }).click();
  await expect(row.getByRole("button", { name: "Désactiver" })).toBeVisible();
  expect(updates.slice(1)).toEqual([{ active: false }, { active: true }]);
  await expect(
    page
      .locator(".teacher-row")
      .filter({ hasText: "admin-test" })
      .getByText("Votre compte"),
  ).toBeVisible();
});
