import { revealTicket } from "./reveal-ticket.js";
import { publicDemoScenario } from "./demo-case.js";
import { randomBytes } from "node:crypto";
import { normalizeAccessCode } from "./access-code.js";
import { AttendanceError, handleAttendance } from "./attendance.js";
import { pool, type PoolClient } from "@workspace/db";
import {
  clearLoginLimit,
  createParticipantSession,
  createTeacherSession,
  decryptTemporaryPassword,
  encryptTemporaryPassword,
  enforceLoginLimit,
  expiredCookieHeader,
  getPrincipal,
  hashToken,
  newId,
  passwordHash,
  readSessionCookie,
  recordFailedLogin,
  cookieHeader,
  token,
  sameOriginMutationAllowed,
  verifyPassword,
  type ParticipantPrincipal,
  type Principal,
  type TeacherPrincipal,
} from "./security.js";
import {
  computeCeiling,
  scoreSubmission,
  type Choice,
  type PanelDistribution,
} from "./scoring.js";
import { deploymentDatabaseError } from "./deployment.js";
import { buildStudentReview, type DeliveryMode } from "./student-review.js";
import { gradeDistribution } from "./grade-distribution.js";
import {
  choiceAnalysisFromSnapshots,
  studentChoiceAnalysis,
  type ChoiceResponse,
} from "./student-choice-analysis.js";
import {
  CUSTOM_SCORING_VERSION,
  defaultRubric,
  parseRubric,
  rubricSummary,
  scoreCustomSubmission,
  type Rubric,
} from "./custom-rubric.js";

type JsonRecord = Record<string, unknown>;
type CaseData = {
  extended_requirements?: boolean;
  organizerName?: string;
  teachingSession?: {
    id: string;
    name: string;
    code?: string;
    position: number;
    total: number;
  };
  sessionMode?: DeliveryMode;
  studentWorkflow?: {
    deliveryMode: DeliveryMode;
    requiredChoices: 5;
    scoringVersion?: string;
    rubric?: Rubric;
  };
  name: string;
  scenario: string;
  instructions: string;
  diagnostics: Array<{ id: string; label: string }>;
  observations: Array<{
    id: string;
    text: string;
    category: string;
    position: number;
  }>;
};
type LaunchRow = {
  id: string;
  prc_id: string;
  owner_id: string;
  role: "panel" | "students";
  name: string;
  code: string;
  status: "open" | "closed" | "revealed" | "published";
  case_version: number;
  case_snapshot: CaseData;
  reference_id: string | null;
  reveals: RevealState;
  created_at: Date;
  closed_at: Date | null;
  published_at: Date | null;
  is_trial: boolean;
  aggregate_snapshot: PanelSnapshot | null;
};
type RevealState = {
  sessionSkipped?: boolean;
  liveSession?: {
    phase: "lobby" | "case" | "answering";
    openedAt?: string;
    endsAt?: string | null;
  };
  diagnosticComparison?: boolean;
  correctedDiagnosticIds?: string[];
  activeDiagnosticId?: string;
  mainDiagnostic: boolean;
  mainArguments: boolean;
  alternativeDiagnostic: boolean;
  alternativeArguments: boolean;
  reference: boolean;
  mainDiagnosticTopOnly?: boolean;
};
type ParticipantResponseData = {
  state: "draft" | "submitted";
  mainDiagnosticId: string | null;
  alternativeDiagnosticId: string | null;
  mainChoices: Choice[];
  alternativeChoices: Choice[];
  updatedAt: string | null;
  revision: number;
};
type PanelSnapshot = {
  totalSubmissions: number;
  minimumPanelSize: number;
  diagnostics: Array<JsonRecord>;
  distributions: PanelDistribution[];
};

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(
  data: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  const outputHeaders = new Headers(headers);
  outputHeaders.set("content-type", "application/json; charset=utf-8");
  outputHeaders.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: outputHeaders });
}

function fail(status: number, message: string): never {
  throw new ApiError(status, message);
}

async function body(request: Request): Promise<JsonRecord> {
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      fail(400, "Le contenu envoyé est invalide.");
    }
    return value as JsonRecord;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    fail(400, "Le contenu envoyé doit être un objet JSON.");
  }
}

function stringValue(value: unknown, name: string, max = 10000): string {
  if (typeof value !== "string" || value.length > max) {
    fail(400, `${name} est invalide.`);
  }
  return value.trim();
}

function passwordValue(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 200) {
    fail(400, `${name} est invalide.`);
  }
  return value;
}

function optionalString(value: unknown, max = 10000): string {
  if (value == null) return "";
  if (typeof value !== "string" || value.length > max) {
    fail(400, "Un champ texte est invalide.");
  }
  return value.trim();
}

function arrayValue(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) fail(400, `${field} doit être une liste.`);
  return value;
}

function segment(value: string | undefined): string {
  if (!value || value.length > 200) fail(400, "Identifiant invalide.");
  return decodeURIComponent(value);
}

function validRole(value: unknown): "panel" | "students" {
  if (value === "panel" || value === "students") return value;
  return fail(400, "Le rôle d’activité est invalide.");
}

function safePrcInput(value: JsonRecord): CaseData {
  const name = optionalString(value.name, 160);
  const scenario = optionalString(value.scenario, 20000);
  const instructions = optionalString(value.instructions, 5000);
  const diagnosticLabels = arrayValue(value.diagnostics, "Les diagnostics")
    .map((item) => stringValue(item, "Un diagnostic", 240))
    .filter(Boolean);
  const uniqueLabels = [...new Set(diagnosticLabels)];
  const observations = arrayValue(value.observations, "Les observations").map(
    (item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        fail(400, "Une observation est invalide.");
      }
      const row = item as JsonRecord;
      const text = optionalString(row.text, 10000);
      const category = optionalString(row.category, 80);
      const position = Number.isInteger(row.position)
        ? Number(row.position)
        : index;
      return {
        id:
          typeof row.id === "string" && /^[0-9a-f-]{36}$/i.test(row.id)
            ? row.id
            : newId(),
        text,
        category,
        position,
      };
    },
  );
  if (observations.length > 200)
    fail(400, "Un PRC ne peut pas dépasser 200 observations.");
  return {
    name,
    scenario,
    instructions,
    diagnostics: uniqueLabels.map((label) => ({ id: newId(), label })),
    observations,
  };
}

function preserveDiagnosticIds(value: CaseData, existing: unknown): CaseData {
  if (!Array.isArray(existing)) return value;
  const priorByLabel = new Map<string, string>();
  for (const item of existing) {
    if (
      item &&
      typeof item === "object" &&
      "id" in item &&
      "label" in item &&
      typeof item.id === "string" &&
      typeof item.label === "string"
    ) {
      priorByLabel.set(item.label, item.id);
    }
  }
  return {
    ...value,
    diagnostics: value.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      id: priorByLabel.get(diagnostic.label) ?? diagnostic.id,
    })),
  };
}

function isComplete(value: CaseData): boolean {
  return missingCase(value).length === 0;
}

function mapPrc(row: JsonRecord) {
  return {
    id: row.prc_id ?? row.id,
    name: row.name ?? "",
    scenario: row.scenario ?? "",
    status: row.status ?? "draft",
    version: Number(row.version ?? row.current_version ?? 1),
    updatedAt: row.updated_at,
    launchCount: Number(row.launch_count ?? 0),
    ...(typeof row.is_owner === "boolean"
      ? {
          ownerUsername: row.owner_username,
          shared: !row.is_owner || Number(row.collaborator_count) > 0,
          permissions: {
            edit: true,
            share: row.is_owner,
            archive: row.is_owner,
            delete: row.is_owner,
            manageSessions: !!row.can_manage_sessions,
          },
        }
      : {}),
  };
}

function mapLaunch(
  row: LaunchRow,
  counts?: { participants: number; submissions: number },
) {
  return {
    id: row.id,
    teachingSession: row.case_snapshot.teachingSession,
    prcId: row.prc_id,
    role: row.role,
    name: row.case_snapshot.name,
    prcName: row.case_snapshot.name,
    caseVersion: row.case_version,
    isTrial: row.is_trial ?? false,
    guidedReview: !!row.case_snapshot.studentWorkflow,
    scoringVersion: row.case_snapshot.studentWorkflow?.scoringVersion,
    grading: launchGrading(row),
    deliveryMode:
      row.case_snapshot.studentWorkflow?.deliveryMode ??
      row.case_snapshot.sessionMode ??
      "synchronous",
    code: row.code,
    status: row.status,
    createdAt: row.created_at,
    participantCount: counts?.participants ?? 0,
    submissionCount: counts?.submissions ?? 0,
    liveSession: row.reveals.liveSession,
    serverNow: new Date().toISOString(),
  };
}

function defaultResponse(): ParticipantResponseData {
  return {
    state: "draft",
    mainDiagnosticId: null,
    alternativeDiagnosticId: null,
    mainChoices: [],
    alternativeChoices: [],
    updatedAt: null,
    revision: 0,
  };
}

function mapResponse(row?: JsonRecord): ParticipantResponseData {
  if (!row) return defaultResponse();
  return {
    state: row.state as "draft" | "submitted",
    mainDiagnosticId: (row.main_diagnostic_id as string | null) ?? null,
    alternativeDiagnosticId:
      (row.alternative_diagnostic_id as string | null) ?? null,
    mainChoices: (row.main_choices as Choice[]) ?? [],
    alternativeChoices: (row.alternative_choices as Choice[]) ?? [],
    updatedAt: row.updated_at
      ? new Date(row.updated_at as string).toISOString()
      : null,
    revision: Number(row.revision ?? 0),
  };
}

function cookieHeaders(cookie?: string): Record<string, string> | undefined {
  return cookie ? { "set-cookie": cookie } : undefined;
}

async function requireTeacher(
  request: Request,
  admin = false,
): Promise<TeacherPrincipal> {
  const principal = await getPrincipal(request);
  if (!principal || principal.kind !== "teacher")
    fail(401, "Connexion enseignante requise.");
  if (principal.mustChangePassword)
    fail(403, "Le mot de passe initial doit être changé.");
  if (admin && principal.role !== "admin")
    fail(403, "Accès réservé à l’administratrice.");
  return principal;
}

async function requireParticipant(
  request: Request,
): Promise<ParticipantPrincipal> {
  const principal = await getPrincipal(request);
  if (!principal || principal.kind !== "participant") {
    fail(401, "Rejoignez d’abord cette activité.");
  }
  return principal;
}

async function requireOwner(
  request: Request,
  launchId: string,
): Promise<{ teacher: TeacherPrincipal; launch: LaunchRow }> {
  const teacher = await requireTeacher(request);
  const result = await pool.query<LaunchRow>(
    "SELECT * FROM prc_private.launches WHERE id = $1 AND prc_private.can_manage_launch(id, $2)",
    [launchId, teacher.id],
  );
  if (!result.rows[0]) fail(404, "Activité introuvable.");
  if (
    request.method === "POST" &&
    /\/(session|close|discussion|reveal|publish)$/.test(
      new URL(request.url).pathname,
    )
  )
    await assertTeachingCurrent(result.rows[0]);
  return { teacher, launch: result.rows[0] };
}

async function lockPrcAccess(
  client: PoolClient,
  prcId: string,
  actorId: string,
  sessions = false,
) {
  const result = await client.query(
    "SELECT id FROM prc_private.prcs WHERE id=$1 FOR UPDATE",
    [prcId],
  );
  if (!result.rows[0]) fail(404, "PRC introuvable.");
  // Sharing changes take the same row lock. Recheck rights with a fresh statement.
  const access = await client.query(
    "SELECT prc_private.can_access_prc($1,$2,$3) AS allowed",
    [prcId, actorId, sessions],
  );
  if (!access.rows[0].allowed) fail(404, "PRC introuvable.");
}

async function lockManagedLaunch(
  client: PoolClient,
  launchId: string,
  actorId: string,
) {
  const result = await client.query(
    "SELECT prc_id,case_snapshot FROM prc_private.launches WHERE id=$1",
    [launchId],
  );
  if (!result.rows[0]) fail(404, "Activité introuvable.");
  const context = result.rows[0].case_snapshot.teachingSession;
  const ids = context
    ? [
        ...new Set(
          (await teachingCases(context.id, client)).map((c) => c.prc_id),
        ),
      ].sort()
    : [result.rows[0].prc_id];
  for (const prcId of ids) await lockPrcAccess(client, prcId, actorId, true);
  return client.query<LaunchRow>(
    "SELECT * FROM prc_private.launches WHERE id=$1 AND prc_private.can_manage_launch(id,$2) FOR UPDATE",
    [launchId, actorId],
  );
}

async function launchCounts(
  launchId: string,
  executor: {
    query: (
      text: string,
      values?: unknown[],
    ) => Promise<{ rows: JsonRecord[] }>;
  } = pool,
) {
  const result = await executor.query(
    `SELECT count(*)::int AS participants,
            count(*) FILTER (WHERE r.state = 'submitted')::int AS submissions
       FROM prc_private.participants p
       LEFT JOIN prc_private.responses r ON r.participant_id = p.id
      WHERE p.launch_id = $1`,
    [launchId],
  );
  return {
    participants: result.rows[0].participants as number,
    submissions: result.rows[0].submissions as number,
  };
}

function validateParticipantResponse(
  input: JsonRecord,
  participant: ParticipantPrincipal,
  launch: LaunchRow,
  current?: JsonRecord,
): Omit<ParticipantResponseData, "state" | "updatedAt" | "revision"> {
  const mainDiagnosticId =
    input.mainDiagnosticId == null
      ? null
      : stringValue(input.mainDiagnosticId, "Impression clinique", 100);
  const alternativeDiagnosticId =
    input.alternativeDiagnosticId == null
      ? null
      : stringValue(
          input.alternativeDiagnosticId,
          "Impression clinique alternative",
          100,
        );
  const validIds = new Set(
    launch.case_snapshot.diagnostics.map((row) => row.id),
  );
  for (const diagnosticId of [mainDiagnosticId, alternativeDiagnosticId]) {
    if (diagnosticId && !validIds.has(diagnosticId)) {
      fail(400, "Choisissez un diagnostic parmi les possibilités du PRC.");
    }
  }
  if (
    mainDiagnosticId &&
    alternativeDiagnosticId &&
    mainDiagnosticId === alternativeDiagnosticId
  ) {
    fail(400, "Les deux impressions cliniques doivent être différentes.");
  }
  const parseChoices = (value: unknown, field: string): Choice[] =>
    arrayValue(value, field).map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        fail(400, "Une justification est invalide.");
      }
      const choice = item as JsonRecord;
      const observationId = stringValue(
        choice.observationId,
        "Observation",
        100,
      );
      if (
        !launch.case_snapshot.observations.some(
          (observation) => observation.id === observationId,
        )
      ) {
        fail(400, "Une observation ne correspond pas à ce cas.");
      }
      if (choice.sign !== "+" && choice.sign !== "-") {
        fail(400, "Chaque observation retenue doit avoir un signe + ou −.");
      }
      if (
        choice.points !== undefined &&
        (participant.role !== "panel" ||
          typeof choice.points !== "number" ||
          !Number.isInteger(choice.points) ||
          choice.points < 1 ||
          choice.points > 3)
      )
        fail(
          400,
          "Les points sont réservés aux experts et doivent être un entier de 1 à 3.",
        );
      return {
        observationId,
        sign: choice.sign,
        ...(choice.points !== undefined ? { points: choice.points } : {}),
      };
    });
  const mainChoices = parseChoices(
    input.mainChoices,
    "La justification principale",
  );
  const alternativeChoices = parseChoices(
    input.alternativeChoices,
    "La justification alternative",
  );
  for (const choices of [mainChoices, alternativeChoices]) {
    if (
      choices.length > 5 ||
      new Set(choices.map((choice) => choice.observationId)).size !==
        choices.length
    ) {
      fail(
        400,
        "Chaque impression clinique accepte au maximum cinq observations distinctes.",
      );
    }
  }
  const maxRole = participant.role === "panel" ? 5 : 5;
  if (mainChoices.length > maxRole || alternativeChoices.length > maxRole) {
    fail(400, "Le maximum est de cinq observations par impression clinique.");
  }

  return {
    mainDiagnosticId,
    alternativeDiagnosticId,
    mainChoices,
    alternativeChoices,
  };
}

async function participantContext(request: Request) {
  const participant = await requireParticipant(request);
  const result = await pool.query<LaunchRow>(
    "SELECT * FROM prc_private.launches WHERE id = $1",
    [participant.launchId],
  );
  const launch = result.rows[0];
  if (!launch) fail(404, "Activité introuvable.");
  if (launch.role !== participant.role)
    fail(403, "Le rôle de cette participation est invalide.");
  return { participant, launch };
}

async function getPanelSnapshot(
  launch: LaunchRow,
  minimumPanelSize: number,
  executor: {
    query: (
      text: string,
      values?: unknown[],
    ) => Promise<{ rows: JsonRecord[] }>;
  } = pool,
): Promise<PanelSnapshot> {
  if (launch.aggregate_snapshot)
    return { ...launch.aggregate_snapshot, minimumPanelSize };
  const result = await executor.query(
    `SELECT r.participant_id, r.main_diagnostic_id, r.alternative_diagnostic_id,
            r.main_choices, r.alternative_choices
       FROM prc_private.responses r
       JOIN prc_private.participants p ON p.id = r.participant_id
      WHERE r.launch_id = $1 AND r.state = 'submitted'
      ORDER BY r.submitted_at`,
    [launch.id],
  );
  const rows = result.rows;
  const totalSubmissions = rows.length;
  const diagnosticCounts = launch.case_snapshot.diagnostics.map(
    (diagnostic) => {
      const mainCount = rows.filter(
        (row) => row.main_diagnostic_id === diagnostic.id,
      ).length;
      const alternativeCount = rows.filter(
        (row) => row.alternative_diagnostic_id === diagnostic.id,
      ).length;
      return {
        diagnosticId: diagnostic.id,
        label: diagnostic.label,
        mainCount,
        mainPercent: totalSubmissions
          ? (mainCount / totalSubmissions) * 100
          : 0,
        alternativeCount,
        alternativePercent: totalSubmissions
          ? (alternativeCount / totalSubmissions) * 100
          : 0,
      };
    },
  );
  const distributions: PanelDistribution[] = [];
  for (const role of ["main", "alternative"] as const) {
    for (const diagnostic of launch.case_snapshot.diagnostics) {
      const matching = rows.filter(
        (row) =>
          (role === "main"
            ? row.main_diagnostic_id
            : row.alternative_diagnostic_id) === diagnostic.id,
      );
      const observations = launch.case_snapshot.observations.map(
        (observation) => {
          let positive = 0;
          let negative = 0;
          let positivePoints = 0;
          let negativePoints = 0;
          for (const response of matching) {
            const choices = (
              role === "main"
                ? response.main_choices
                : response.alternative_choices
            ) as Choice[];
            const choice = choices.find(
              (item) => item.observationId === observation.id,
            );
            // Historical submitted responses without weights retain one point.
            if (choice?.sign === "+") {
              positive++;
              positivePoints += choice.points ?? 1;
            }
            if (choice?.sign === "-") {
              negative++;
              negativePoints += choice.points ?? 1;
            }
          }
          return {
            observationId: observation.id,
            label: observation.text,
            category: observation.category,
            positive,
            negative,
            positivePoints,
            negativePoints,
            notSelected: matching.length - positive - negative,
            positivePercent: matching.length
              ? (positive / matching.length) * 100
              : 0,
            negativePercent: matching.length
              ? (negative / matching.length) * 100
              : 0,
            notSelectedPercent: matching.length
              ? ((matching.length - positive - negative) / matching.length) *
                100
              : 0,
          };
        },
      );
      distributions.push({
        diagnosticId: diagnostic.id,
        role,
        expertCount: matching.length,
        observations,
        ceiling: computeCeiling(observations),
      });
    }
  }
  const snapshot = {
    totalSubmissions,
    minimumPanelSize,
    diagnostics: diagnosticCounts,
    distributions,
  };
  if (launch.status !== "open") {
    await executor.query(
      "UPDATE prc_private.launches SET aggregate_snapshot=COALESCE(aggregate_snapshot,$1::jsonb) WHERE id=$2",
      [JSON.stringify(snapshot), launch.id],
    );
  }
  return snapshot;
}

function caseForJoin(launch: LaunchRow, participant?: ParticipantPrincipal) {
  const waiting = launch.reveals.liveSession?.phase === "lobby";
  return {
    launchId: launch.id,
    teachingSession: launch.case_snapshot.teachingSession,
    caseCount: launch.case_snapshot.teachingSession?.total ?? 1,
    teacherName: launch.case_snapshot.organizerName,
    ...(participant ? { pseudonym: participant.pseudonym } : {}),
    role: launch.role,
    name: launch.case_snapshot.name,
    isTrial: launch.is_trial ?? false,
    guidedReview: !!launch.case_snapshot.studentWorkflow,
    scoringVersion: launch.case_snapshot.studentWorkflow?.scoringVersion,
    grading: launchGrading(launch),
    deliveryMode:
      launch.case_snapshot.studentWorkflow?.deliveryMode ??
      launch.case_snapshot.sessionMode ??
      "synchronous",
    requiredChoices:
      launch.case_snapshot.studentWorkflow?.requiredChoices ?? null,
    status: launch.status,
    liveSession: launch.reveals.liveSession,
    scenario: waiting ? "" : launch.case_snapshot.scenario,
    instructions: waiting ? "" : launch.case_snapshot.instructions,
    diagnostics: waiting ? [] : launch.case_snapshot.diagnostics,
    observations: waiting ? [] : launch.case_snapshot.observations,
  };
}

function missingCase(value: CaseData): string[] {
  const extended = value.extended_requirements;
  const count = extended
    ? new Set(
        value.diagnostics
          .map((d) =>
            d.label.trim().replace(/\s+/g, " ").toLocaleLowerCase("fr"),
          )
          .filter(Boolean),
      ).size
    : value.diagnostics.length;
  return [
    ...(!value.name ? ["Donnez un nom au PRC."] : []),
    ...(!value.scenario ? ["Rédigez le scénario clinique."] : []),
    ...(count < (extended ? 4 : 2)
      ? [
          extended
            ? "Au moins 4 diagnostics distincts, idéalement 6."
            : "Ajoutez au moins deux diagnostics distincts.",
        ]
      : []),
    ...(value.observations.filter((row) => row.text.trim()).length <
    (extended ? 20 : 5)
      ? [
          extended
            ? "Au moins 20 données cliniques, idéalement 25."
            : "Ajoutez au moins cinq observations non vides pour le panel.",
        ]
      : []),
  ];
}

async function workflowFor(prcId: string, version: number, value: CaseData) {
  const missing = missingCase(value);
  const result = await pool.query(
    `SELECT l.id, l.status, r.status AS reference_status, r.snapshot->'rubric'->>'revision' AS rubric_revision
       FROM prc_private.launches l LEFT JOIN prc_private.references r ON r.launch_id = l.id
      WHERE l.prc_id = $1 AND l.case_version = $2 AND l.role = 'panel' AND NOT l.is_trial
      ORDER BY (r.status = 'validated') DESC NULLS LAST, l.created_at DESC LIMIT 1`,
    [prcId, version],
  );
  const panel = result.rows[0];
  return {
    step: missing.length
      ? "prepare"
      : panel?.reference_status === "validated"
        ? "students"
        : panel && panel.status !== "open"
          ? "reference"
          : "panel",
    missing,
    panelLaunchId: panel?.id ?? null,
    referenceStatus: panel?.reference_status ?? null,
    rubricRevision: Number(panel?.rubric_revision ?? 1),
  };
}

function mapReference(
  reference: JsonRecord | undefined,
  fallbackCase?: CaseData,
) {
  if (!reference) return null;
  const snapshot = reference.snapshot as PanelSnapshot & {
    scoring?: JsonRecord;
    case?: CaseData;
    rubric?: Rubric;
  };
  const rubricCase = snapshot.case ?? fallbackCase;
  return {
    status: reference.status,
    minimumPanelSize: reference.minimum_panel_size,
    panelSize: reference.panel_size,
    explanation: reference.explanation,
    scoring: snapshot.scoring,
    diagnostics: snapshot.diagnostics,
    distributions: snapshot.distributions,
    rubric:
      snapshot.rubric ??
      (rubricCase
        ? defaultRubric(rubricCase, snapshot.distributions)
        : undefined),
    suggestedRubric: rubricCase
      ? defaultRubric(rubricCase, snapshot.distributions)
      : undefined,
  };
}

function maskAggregate(
  snapshot: PanelSnapshot,
  reveals: RevealState,
  all = false,
): JsonRecord {
  const highest = Math.max(
    0,
    ...snapshot.diagnostics.map((row) => Number(row.mainCount ?? 0)),
  );
  const diagnostics = snapshot.diagnostics
    .map((row) => {
      const visible: JsonRecord = {
        diagnosticId: row.diagnosticId,
        label: row.label,
      };
      if (all || reveals.mainDiagnostic) {
        if (
          all ||
          !reveals.mainDiagnosticTopOnly ||
          Number(row.mainCount) === highest
        ) {
          visible.mainCount = row.mainCount;
          visible.mainPercent = row.mainPercent;
        }
      }
      if (all || reveals.alternativeDiagnostic) {
        visible.alternativeCount = row.alternativeCount;
        visible.alternativePercent = row.alternativePercent;
      }
      return visible;
    })
    .filter((row) => "mainCount" in row || "alternativeCount" in row);
  return {
    totalSubmissions: snapshot.totalSubmissions,
    minimumPanelSize: snapshot.minimumPanelSize,
    diagnostics,
    distributions: snapshot.distributions.filter(
      (row) =>
        all ||
        (row.role === "main"
          ? reveals.mainArguments
          : reveals.alternativeArguments),
    ),
  };
}

async function launchReference(
  launch: LaunchRow,
): Promise<JsonRecord | undefined> {
  const result = launch.reference_id
    ? await pool.query("SELECT * FROM prc_private.references WHERE id = $1", [
        launch.reference_id,
      ])
    : await pool.query(
        "SELECT * FROM prc_private.references WHERE launch_id = $1",
        [launch.id],
      );
  return result.rows[0];
}

async function visibleAggregates(launch: LaunchRow, all = false) {
  if (launch.status === "open")
    return { panel: {}, class: {}, reference: null };
  all = all || (launch.role === "panel" && launch.reveals.reference);
  const ownAggregate = await getPanelSnapshot(launch, 1);
  let panelAggregate: PanelSnapshot | undefined;
  const reference = await launchReference(launch);
  if (launch.role === "panel") panelAggregate = ownAggregate;
  else if (reference) panelAggregate = reference.snapshot as PanelSnapshot;
  const visibleReference =
    reference && (all || launch.reveals.reference)
      ? {
          explanation: reference.explanation,
          scoring: (reference.snapshot as JsonRecord).scoring ?? {},
        }
      : null;
  return {
    panel: panelAggregate
      ? {
          ...maskAggregate(panelAggregate, launch.reveals, all),
          referenceVisible: all || launch.reveals.reference,
          reference: visibleReference,
        }
      : {},
    class:
      launch.role === "students"
        ? maskAggregate(ownAggregate, launch.reveals, all)
        : {},
    reference: visibleReference,
  };
}

function launchGrading(launch: LaunchRow) {
  const rubric = launch.case_snapshot.studentWorkflow?.rubric;
  return rubric
    ? rubricSummary(rubric)
    : {
        maximum: 20,
        attainableMaximum: 20,
        mainDiagnosisMaximum: 2,
        alternativeDiagnosisMaximum: 2,
        clinicalMaximum: 8,
      };
}

async function launchGradeDistribution(
  launch: LaunchRow,
  teacherPreview = false,
) {
  if (
    launch.role !== "students" ||
    (launch.status !== "published" &&
      !(teacherPreview && launch.status !== "open"))
  )
    return undefined;
  const result = await pool.query<{ state: string; score: string | null }>(
    `SELECT COALESCE(r.state,'draft') AS state, r.score
      FROM prc_private.participants p LEFT JOIN prc_private.responses r ON r.participant_id=p.id
      WHERE p.launch_id=$1 AND p.role='students'`,
    [launch.id],
  );
  return gradeDistribution(result.rows, launchGrading(launch).maximum);
}

// Only immutable, collective counts enter this bounded cache. Each response still
// applies the current reveal mask and computes personal feedback separately.
const closedChoices = new Map<
  string,
  ReturnType<typeof choiceAnalysisFromSnapshots>
>();
function frozenChoices(launch: LaunchRow, panel: PanelSnapshot) {
  if (!launch.closed_at || !launch.aggregate_snapshot) return undefined;
  const key = [
    launch.id,
    launch.closed_at.toISOString(),
    launch.reference_id,
  ].join("/");
  let choices = closedChoices.get(key);
  if (!choices) {
    choices = choiceAnalysisFromSnapshots(
      launch.case_snapshot,
      launch.aggregate_snapshot,
      panel,
    );
    if (closedChoices.size >= 8)
      closedChoices.delete(closedChoices.keys().next().value!);
    closedChoices.set(key, choices);
  }
  return choices;
}

async function studentDiscussion(
  launch: LaunchRow,
  response?: ParticipantResponseData,
  all = false,
) {
  const workflow = launch.case_snapshot.studentWorkflow;
  if (!workflow) return undefined;
  const asynchronous = workflow.deliveryMode === "asynchronous";
  const submitted = response?.state === "submitted";
  if (
    (!all && asynchronous && !submitted) ||
    (!all && !asynchronous && launch.status === "open")
  )
    return undefined;
  const reference = await launchReference(launch);
  if (!reference || reference.status !== "validated")
    fail(409, "Le corrigé validé est introuvable.");
  const comparisonVisible =
    !asynchronous &&
    (all ||
      launch.status === "published" ||
      !!launch.reveals.diagnosticComparison);
  const diagnosticIds =
    asynchronous && !all
      ? [response!.mainDiagnosticId, response!.alternativeDiagnosticId].filter(
          (id): id is string => !!id,
        )
      : all || launch.status === "published"
        ? launch.case_snapshot.diagnostics.map((row) => row.id)
        : (launch.reveals.correctedDiagnosticIds ?? []);
  return {
    ...buildStudentReview({
      mode: workflow.deliveryMode,
      caseData: launch.case_snapshot,
      panel: reference.snapshot as PanelSnapshot,
      ...(comparisonVisible
        ? {
            classroom: await getPanelSnapshot(launch, 1),
            classChoices: frozenChoices(
              launch,
              reference.snapshot as PanelSnapshot,
            ),
          }
        : {}),
      comparisonVisible,
      diagnosticIds,
      activeDiagnosticId: launch.reveals.activeDiagnosticId,
      scoringVersion: workflow.scoringVersion,
      rubric: workflow.rubric,
      ...(submitted ? { response } : {}),
    }),
    ...(all ||
    asynchronous ||
    launch.status === "published" ||
    launch.reveals.reference
      ? { explanation: reference.explanation }
      : {}),
  };
}

async function validatedReferenceFor(
  client: PoolClient,
  prcId: string,
  version: number,
) {
  return (
    await client.query(
      `SELECT r.id,r.snapshot FROM prc_private.references r JOIN prc_private.launches panel ON panel.id=r.launch_id
     WHERE panel.prc_id=$1 AND panel.case_version=$2 AND panel.role='panel' AND NOT panel.is_trial AND r.status='validated'
     ORDER BY r.validated_at DESC,r.id DESC LIMIT 1`,
      [prcId, version],
    )
  ).rows[0];
}
function teachingInput(input: JsonRecord) {
  const role = validRole(input.role),
    deliveryMode = input.deliveryMode ?? "synchronous";
  if (deliveryMode !== "synchronous" && deliveryMode !== "asynchronous")
    fail(400, "Mode de séance invalide.");
  if (role !== "students" && deliveryMode === "asynchronous")
    fail(400, "Le parcours autonome est réservé aux séances étudiantes.");
  const values = arrayValue(input.prcIds, "Cas de la séance");
  if (
    !values.length ||
    values.length > 20 ||
    new Set(values).size !== values.length ||
    values.some(
      (id) =>
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        ),
    )
  )
    fail(400, "Choisissez de 1 à 20 PRC distincts, dans l’ordre souhaité.");
  return {
    role,
    deliveryMode: deliveryMode as DeliveryMode,
    ids: values as string[],
  };
}
async function teachingPreparation(
  client: PoolClient,
  teacher: TeacherPrincipal,
  ids: string[],
  role: "panel" | "students",
  deliveryMode: "synchronous" | "asynchronous",
) {
  const records: Array<{
    id: string;
    version: number;
    data: CaseData;
    grading: ReturnType<typeof rubricSummary> | null;
    referenceId: string | null;
    rubric: Rubric | null;
  }> = [];
  for (const id of ids) {
    const r = (
      await client.query(
        `SELECT p.extended_requirements,p.current_version,p.archived_at,v.name,v.scenario,v.instructions,v.diagnostics,v.observations FROM prc_private.prcs p JOIN prc_private.prc_versions v ON v.prc_id=p.id AND v.version=p.current_version WHERE p.id=$1`,
        [id],
      )
    ).rows[0];
    if (!r) fail(404, "PRC introuvable.");
    if (r.archived_at)
      fail(
        409,
        `Restaurez le PRC « ${r.name} » avant de préparer cette séance.`,
      );
    const missing = missingCase(r);
    if (missing.length) fail(409, `${r.name} : ${missing.join(" ")}`);
    const data: CaseData = {
      name: r.name,
      scenario: r.scenario,
      instructions: r.instructions,
      diagnostics: r.diagnostics,
      observations: r.observations,
    };
    const reference =
      role === "students"
        ? await validatedReferenceFor(client, id, r.current_version)
        : undefined;
    if (role === "students" && !reference)
      fail(
        409,
        `Validez d’abord le corrigé de la version actuelle du PRC « ${r.name} ».`,
      );
    const rubric = reference
      ? (reference.snapshot.rubric ??
        defaultRubric(data, reference.snapshot.distributions))
      : undefined;
    records.push({
      id,
      version: r.current_version,
      data,
      grading: rubric ? rubricSummary(rubric) : null,
      referenceId: reference?.id ?? null,
      rubric: rubric ?? null,
    });
  }
  const sum = (field: "maximum" | "attainableMaximum") =>
    Math.round(
      records.reduce((n, c) => n + (c.grading?.[field] ?? 0), 0) * 100,
    ) / 100;
  return {
    role,
    deliveryMode,
    maximum: role === "students" ? sum("maximum") : null,
    attainableMaximum: role === "students" ? sum("attainableMaximum") : null,
    preparationToken: hashToken(
      JSON.stringify({ teacherId: teacher.id, role, deliveryMode, records }),
    ),
    cases: records.map((c) => ({
      id: c.id,
      version: c.version,
      corrected: !!c.referenceId,
      grading: c.grading,
      ...c.data,
    })),
  };
}

async function createLaunch(
  request: Request,
  prcId: string,
  input: JsonRecord,
  forceTrial = false,
  reuseDemoSession = false,
  context?: { client: PoolClient; teacher: TeacherPrincipal },
) {
  const teacher = context?.teacher ?? (await requireTeacher(request));
  const role = forceTrial ? "panel" : validRole(input.role);
  const isTrial = forceTrial || input.isTrial === true;
  if (
    input.sessionMode !== undefined &&
    !["synchronous", "asynchronous"].includes(String(input.sessionMode))
  )
    fail(400, "Choisissez une modalité de séance valide.");
  if (
    role === "students" &&
    input.sessionMode !== undefined &&
    input.sessionMode !== input.deliveryMode
  )
    fail(400, "La modalité de séance doit correspondre au groupe étudiant.");
  const managedSession = !isTrial && input.sessionMode === "synchronous";
  const client = context?.client ?? (await pool.connect());
  try {
    if (!context) await client.query("BEGIN");
    await lockPrcAccess(client, prcId, teacher.id, true);
    const prcResult = await client.query(
      `SELECT p.owner_id, p.extended_requirements, p.current_version, p.archived_at, p.is_demo, v.name, v.scenario, v.instructions, v.diagnostics, v.observations
       FROM prc_private.prcs p JOIN prc_private.prc_versions v ON v.prc_id = p.id AND v.version = p.current_version
      WHERE p.id = $1 AND prc_private.can_access_prc(p.id, $2, true)`,
      [prcId, teacher.id],
    );
    const prc = prcResult.rows[0];
    if (!prc) fail(404, "PRC introuvable.");
    if (prc.archived_at)
      fail(409, "Restaurez ce PRC archivé avant de le lancer.");
    if (reuseDemoSession && (!prc.is_demo || role !== "students" || isTrial))
      fail(409, "Ce lancement est réservé à la démonstration étudiante.");
    const caseSnapshot: CaseData = {
      organizerName: teacher.username,
      ...(input.sessionMode !== undefined
        ? { sessionMode: input.sessionMode as DeliveryMode }
        : {}),
      name: prc.name,
      scenario: prc.scenario,
      instructions: prc.instructions,
      diagnostics: prc.diagnostics,
      observations: prc.observations,
    };
    if (input.deliveryMode !== undefined) {
      if (
        role !== "students" ||
        !["synchronous", "asynchronous"].includes(String(input.deliveryMode))
      )
        fail(
          400,
          "Choisissez une modalité synchrone ou asynchrone pour le groupe étudiant.",
        );
      caseSnapshot.studentWorkflow = {
        deliveryMode: input.deliveryMode as DeliveryMode,
        requiredChoices: 5,
        scoringVersion: CUSTOM_SCORING_VERSION,
      };
    }
    if (reuseDemoSession) {
      caseSnapshot.instructions =
        "Choisissez deux diagnostics distincts. Pour chaque impression clinique, sélectionnez exactement cinq données cliniques en précisant leur signe (+ ou −). Vous n’avez pas de note d’importance à attribuer : les pondérations viennent du panel fictif. Les réponses et le corrigé de cette démonstration sont fictifs.";
    }
    const missing = missingCase({
      ...caseSnapshot,
      extended_requirements: prc.extended_requirements,
    });
    if (missing.length) fail(409, missing.join(" "));
    let referenceId: string | null = null;
    if (role === "students") {
      const reference = await validatedReferenceFor(
        client,
        prcId,
        prc.current_version,
      );
      if (!reference)
        fail(
          409,
          "Fermez un panel, générez puis validez un corrigé pour cette version du PRC avant de lancer les étudiants.",
        );
      referenceId = reference.id;
      if (caseSnapshot.studentWorkflow) {
        const snapshot = reference.snapshot as PanelSnapshot & {
          rubric?: Rubric;
        };
        caseSnapshot.studentWorkflow.rubric =
          snapshot.rubric ??
          defaultRubric(caseSnapshot, snapshot.distributions);
      }
    }
    if (reuseDemoSession) {
      const existing = await client.query<LaunchRow>(
        `SELECT * FROM prc_private.launches WHERE prc_id=$1 AND case_version=$2
          AND role='students' AND NOT is_trial AND status='open'
          AND case_snapshot->'studentWorkflow'->>'deliveryMode'=$3
          AND case_snapshot->'studentWorkflow'->>'scoringVersion'=$4
          AND case_snapshot->'studentWorkflow'->'rubric'->>'revision'=$5
          AND (reveals->'liveSession' IS NOT NULL)=$6
          ORDER BY created_at DESC LIMIT 1`,
        [
          prcId,
          prc.current_version,
          input.deliveryMode,
          CUSTOM_SCORING_VERSION,
          String(caseSnapshot.studentWorkflow?.rubric?.revision),
          managedSession,
        ],
      );
      if (existing.rows[0]) {
        if (!context) await client.query("COMMIT");
        return existing.rows[0];
      }
    }
    const result = await client.query<LaunchRow>(
      `INSERT INTO prc_private.launches
      (id, prc_id, owner_id, role, name, code, status, case_version, case_snapshot, reference_id, is_trial)
     VALUES ($1,$2,$3,$4,$5,$6,'open',$7,$8::jsonb,$9,$10) RETURNING *`,
      [
        newId(),
        prcId,
        prc.owner_id,
        role,
        caseSnapshot.name,
        await publicCode(client),
        prc.current_version,
        JSON.stringify(caseSnapshot),
        referenceId,
        isTrial,
      ],
    );
    if (managedSession) {
      const updated = await client.query<LaunchRow>(
        "UPDATE prc_private.launches SET reveals=reveals || $1::jsonb WHERE id=$2 RETURNING *",
        [
          JSON.stringify({ liveSession: { phase: "lobby" } }),
          result.rows[0].id,
        ],
      );
      result.rows[0] = updated.rows[0];
    }
    if (!context) await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    if (!context) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (!context) client.release();
  }
}

type TeachingSessionRow = {
  id: string;
  owner_id: string;
  name: string;
  code: string;
  role: "panel" | "students";
  status: "open" | "finished";
  current_position: number;
  delivery_mode?: "synchronous" | "asynchronous";
  archived_at: string | null;
  created_at: string;
  finished_at: string | null;
};

async function teachingReady() {
  const ready = await pool.query(
    "SELECT to_regclass('prc_private.teaching_sessions') IS NOT NULL AS ready",
  );
  if (!ready.rows[0].ready)
    fail(
      503,
      "Installez la migration 005_teaching_sessions.sql dans Supabase pour activer les séances.",
    );
}
async function asyncTeachingReady() {
  const ready = await pool.query(
    "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='prc_private' AND table_name='teaching_sessions' AND column_name='delivery_mode') AS ready",
  );
  if (!ready.rows[0].ready)
    fail(
      503,
      "Installez la migration 006_async_teaching_sessions.sql ou le script complet des séances dans Supabase.",
    );
}
async function lockTeachingParticipant(
  client: PoolClient,
  participant: ParticipantPrincipal,
) {
  if (!participant.teachingSessionId) return;
  const session = (
    await client.query<TeachingSessionRow>(
      "SELECT * FROM prc_private.teaching_sessions WHERE id=$1 FOR SHARE",
      [participant.teachingSessionId],
    )
  ).rows[0];
  const member = (
    await client.query(
      "SELECT * FROM prc_private.teaching_members WHERE id=$1 FOR UPDATE",
      [participant.teachingMemberId],
    )
  ).rows[0];
  const position =
    session.delivery_mode === "asynchronous"
      ? member.current_position
      : session.current_position;
  const current = (
    await client.query(
      "SELECT launch_id FROM prc_private.teaching_session_cases WHERE session_id=$1 AND position=$2",
      [session.id, position],
    )
  ).rows[0];
  if (
    current?.launch_id !== participant.launchId ||
    session.status !== "open" ||
    (session.delivery_mode === "asynchronous" && member.finished_at)
  )
    fail(
      409,
      "Le parcours a avancé ou la séance est terminée. Actualisez votre page.",
    );
  return session;
}
async function ownedTeachingSession(request: Request, id: string) {
  const teacher = await requireTeacher(request);
  const result = await pool.query<TeachingSessionRow>(
    "SELECT * FROM prc_private.teaching_sessions WHERE id=$1 AND prc_private.can_manage_teaching_session(id,$2)",
    [id, teacher.id],
  );
  if (!result.rows[0]) fail(404, "Séance introuvable ou accès aux cas retiré.");
  return { teacher, session: result.rows[0] };
}
async function teachingCases(
  id: string,
  executor: typeof pool | PoolClient = pool,
) {
  return (
    await executor.query<LaunchRow & { position: number }>(
      `SELECT l.*,c.position FROM prc_private.teaching_session_cases c JOIN prc_private.launches l ON l.id=c.launch_id WHERE c.session_id=$1 ORDER BY c.position`,
      [id],
    )
  ).rows;
}
async function assertTeachingCurrent(
  launch: LaunchRow,
  executor: typeof pool | PoolClient = pool,
) {
  const context = launch.case_snapshot.teachingSession;
  if (!context) return;
  const found = await executor.query(
    "SELECT 1 FROM prc_private.teaching_sessions WHERE id=$1 AND current_position=$2 AND status='open' AND COALESCE(to_jsonb(teaching_sessions)->>'delivery_mode','synchronous')='synchronous'",
    [context.id, context.position],
  );
  if (!found.rows[0]) fail(409, "Ce cas n’est pas le cas actif de la séance.");
}
async function lockTeaching(
  client: PoolClient,
  id: string,
  teacher: TeacherPrincipal,
) {
  // Follow the same order as launch actions: PRCs (sorted), then session, then launches.
  const cases = await teachingCases(id, client);
  for (const prcId of [...new Set(cases.map((c) => c.prc_id))].sort())
    await lockPrcAccess(client, prcId, teacher.id, true);
  const result = await client.query<TeachingSessionRow>(
    "SELECT * FROM prc_private.teaching_sessions WHERE id=$1 AND prc_private.can_manage_teaching_session(id,$2) FOR UPDATE",
    [id, teacher.id],
  );
  if (!result.rows[0]) fail(404, "Séance introuvable ou accès aux cas retiré.");
  return { session: result.rows[0], cases: await teachingCases(id, client) };
}
async function teachingRecords(session: TeachingSessionRow) {
  const cases = await teachingCases(session.id);
  const members = (
    await pool.query(
      "SELECT id,pseudonym FROM prc_private.teaching_members WHERE session_id=$1 ORDER BY created_at",
      [session.id],
    )
  ).rows;
  const copies = (
    await pool.query(
      `SELECT p.teaching_member_id AS member_id,p.launch_id,r.state,r.score FROM prc_private.participants p JOIN prc_private.responses r ON r.participant_id=p.id WHERE p.teaching_member_id IN (SELECT id FROM prc_private.teaching_members WHERE session_id=$1)`,
      [session.id],
    )
  ).rows;
  const maximum =
    Math.round(
      cases
        .filter((c) => !c.reveals.sessionSkipped)
        .reduce((sum, c) => sum + launchGrading(c).maximum, 0) * 100,
    ) / 100;
  const byMemberAndLaunch = new Map(
    copies.map((r) => [r.member_id + "/" + r.launch_id, r]),
  );
  const records = members.map((member) => {
    const perCase = cases.map((c) => {
      const response = byMemberAndLaunch.get(member.id + "/" + c.id);
      const submitted = response?.state === "submitted";
      const visible =
        (c.status === "published" ||
          session.delivery_mode === "asynchronous") &&
        submitted &&
        response.score !== null;
      return {
        position: c.position,
        name: c.case_snapshot.name,
        submitted,
        skipped: !!c.reveals.sessionSkipped,
        reviewAvailable:
          !c.reveals.sessionSkipped &&
          (session.role === "panel"
            ? submitted
            : c.status === "published" ||
              (session.delivery_mode === "asynchronous" && submitted)),
        maximum: launchGrading(c).maximum,
        score: visible ? Number(response.score) : null,
      };
    });
    const assessed = perCase.filter((c) => !c.skipped);
    const complete =
      assessed.length > 0 && assessed.every((c) => c.score !== null);
    const current = perCase[session.current_position];
    return {
      id: member.id,
      pseudonym: member.pseudonym,
      currentSubmitted: current?.submitted ?? false,
      submittedCount: perCase.filter((c) => c.submitted).length,
      complete,
      score: complete
        ? Math.round(
            perCase.reduce((sum, c) => sum + Number(c.score), 0) * 100,
          ) / 100
        : null,
      subtotal:
        Math.round(perCase.reduce((sum, c) => sum + (c.score ?? 0), 0) * 100) /
        100,
      gradedMaximum:
        Math.round(
          perCase
            .filter((c) => c.score !== null)
            .reduce((sum, c) => sum + c.maximum, 0) * 100,
        ) / 100,
      cases: perCase,
    };
  });
  return {
    records,
    maximum,
    caseCount: cases.length,
    memberCount: members.length,
    gradedCaseCount: cases.filter((c) => !c.reveals.sessionSkipped).length,
  };
}

// Share concurrent reads of a finished cohort. The private response is still
// projected separately for each authenticated member after the read completes.
const finishedReports = new Map<string, ReturnType<typeof teachingRecords>>();
async function teachingReport(session: TeachingSessionRow, memberId?: string) {
  let pending = finishedReports.get(session.id);
  if (!pending) {
    pending = teachingRecords(session);
    if (session.status === "finished") {
      pending = pending.finally(() => finishedReports.delete(session.id));
      finishedReports.set(session.id, pending);
    }
  }
  const { records, maximum, ...counts } = await pending;
  const own = records.find((r) => r.id === memberId);
  return {
    maximum,
    ...counts,
    ...(session.role === "students" &&
    maximum > 0 &&
    (!memberId ||
      memberId === "anonymous-projection" ||
      session.status === "finished")
      ? {
          distribution: gradeDistribution(
            records.map((r) => ({
              state: r.complete ? "submitted" : "draft",
              score: r.score,
            })),
            maximum,
          ),
        }
      : {}),
    ...(memberId
      ? { own: own ? { ...own, id: undefined, pseudonym: undefined } : null }
      : { members: records }),
  };
}

async function participantResultsData(
  launch: LaunchRow,
  responseRow: JsonRecord | undefined,
) {
  const submitted = responseRow?.state === "submitted";
  const workflow = launch.case_snapshot.studentWorkflow;
  const published =
    launch.role === "students" &&
    (launch.status === "published" ||
      (workflow?.deliveryMode === "asynchronous" && submitted));
  const score =
    published && submitted && responseRow.score !== null
      ? Number(responseRow.score)
      : null;
  return {
    published,
    case: caseForJoin(launch),
    response: mapResponse(responseRow),
    score,
    percentage:
      score === null ? null : (score / launchGrading(launch).maximum) * 100,
    components:
      published && submitted ? (responseRow.score_components ?? {}) : {},
    role: launch.role,
    status: launch.status,
    reveals: launch.reveals,
    ...(workflow
      ? { panel: {}, class: {}, reference: null }
      : await visibleAggregates(launch, published)),
    ...(workflow?.deliveryMode === "synchronous" &&
    launch.role === "students" &&
    process.env.PRC_REVEAL_URL &&
    process.env.PRC_REVEAL_PUBLIC_KEY &&
    process.env.PRC_REVEAL_KID &&
    process.env.PRC_REVEAL_ES256_PEM
      ? { revealSignal: true }
      : {}),
    guidedReview: !!workflow,
    deliveryMode: workflow?.deliveryMode ?? "synchronous",
    gradeDistribution: await launchGradeDistribution(launch),
    studentReview: await studentDiscussion(
      launch,
      responseRow ? mapResponse(responseRow) : undefined,
    ),
    ...(launch.role === "panel" && submitted && launch.status !== "open"
      ? { expertPanel: await getPanelSnapshot(launch, 1) }
      : {}),
  };
}

async function handleTeaching(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url),
    path = url.pathname.replace(/\/+$/, ""),
    method = request.method;
  const rawJoinCode = path.match(/^\/api\/join\/([^/]+)$/)?.[1];
  const joinCode = rawJoinCode
    ? normalizeAccessCode(decodeURIComponent(rawJoinCode))
    : "";
  const isSessionCode = Boolean(joinCode);
  const relevant =
    path.startsWith("/api/teaching-sessions") ||
    path.startsWith("/api/participant/teaching-session") ||
    isSessionCode;
  if (!relevant) return;
  await teachingReady();
  if (path === "/api/teaching-sessions/options" && method === "GET") {
    const teacher = await requireTeacher(request);
    const rows = (
      await pool.query(
        `SELECT p.id,p.extended_requirements,p.current_version,v.name,v.scenario,v.instructions,v.diagnostics,v.observations,
      EXISTS(SELECT 1 FROM prc_private.launches l JOIN prc_private.references r ON r.launch_id=l.id WHERE l.prc_id=p.id AND l.case_version=p.current_version AND NOT l.is_trial AND r.status='validated') AS corrected
      FROM prc_private.prcs p JOIN prc_private.prc_versions v ON v.prc_id=p.id AND v.version=p.current_version
      WHERE NOT p.is_demo AND p.archived_at IS NULL AND prc_private.can_access_prc(p.id,$1,true) ORDER BY p.updated_at DESC`,
        [teacher.id],
      )
    ).rows;
    return send(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        version: r.current_version,
        ready: !missingCase(r).length,
        corrected: r.corrected,
      })),
    );
  }
  if (path === "/api/teaching-sessions/preview" && method === "POST") {
    const teacher = await requireTeacher(request),
      input = teachingInput(await body(request));
    if (input.deliveryMode === "asynchronous") await asyncTeachingReady();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const id of [...input.ids].sort())
        await lockPrcAccess(client, id, teacher.id, true);
      const preview = await teachingPreparation(
        client,
        teacher,
        input.ids,
        input.role,
        input.deliveryMode,
      );
      await client.query("COMMIT");
      return send(preview);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  if (path === "/api/teaching-sessions" && method === "GET") {
    const teacher = await requireTeacher(request);
    const sessions = (
      await pool.query(
        `SELECT s.*,(SELECT count(*)::int FROM prc_private.teaching_session_cases c WHERE c.session_id=s.id) AS case_count,
      (SELECT count(*)::int FROM prc_private.teaching_members m WHERE m.session_id=s.id) AS member_count
      FROM prc_private.teaching_sessions s WHERE prc_private.can_manage_teaching_session(s.id,$1) AND (s.archived_at IS NOT NULL)=$2 ORDER BY s.created_at DESC`,
        [teacher.id, url.searchParams.get("archived") === "true"],
      )
    ).rows;
    return send(
      sessions.map((s) => ({
        ...s,
        owner_id: undefined,
        deliveryMode: s.delivery_mode ?? "synchronous",
        currentPosition: s.current_position,
        caseCount: s.case_count,
        memberCount: s.member_count,
      })),
    );
  }
  if (path === "/api/teaching-sessions" && method === "POST") {
    const teacher = await requireTeacher(request),
      input = await body(request);
    const name = stringValue(input.name, "Nom de la séance", 160);
    if (!name) fail(400, "Nommez la séance.");
    const { role, deliveryMode, ids } = teachingInput(input);
    if (deliveryMode === "asynchronous") await asyncTeachingReady();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const id of [...(ids as string[])].sort())
        await lockPrcAccess(client, id, teacher.id, true);
      if (input.preparationToken !== undefined) {
        if (
          typeof input.preparationToken !== "string" ||
          !/^[a-f0-9]{64}$/.test(input.preparationToken)
        )
          fail(400, "Le récapitulatif de la séance est invalide.");
        const preview = await teachingPreparation(
          client,
          teacher,
          ids,
          role,
          deliveryMode,
        );
        if (input.preparationToken !== preview.preparationToken)
          fail(
            409,
            "Les cas ou leurs barèmes ont changé. Actualisez le récapitulatif avant de créer la séance.",
          );
      }
      const id = newId(),
        code = await publicCode(client, true, input.code);
      await client.query(
        "INSERT INTO prc_private.teaching_sessions(id,owner_id,name,code,role) VALUES($1,$2,$3,$4,$5)",
        [id, teacher.id, name, code, role],
      );
      if (deliveryMode === "asynchronous")
        await client.query(
          "UPDATE prc_private.teaching_sessions SET delivery_mode='asynchronous' WHERE id=$1",
          [id],
        );
      for (let position = 0; position < ids.length; position++) {
        const launch = await createLaunch(
          request,
          String(ids[position]),
          {
            role,
            sessionMode: deliveryMode,
            ...(role === "students" ? { deliveryMode } : {}),
          },
          false,
          false,
          { client, teacher },
        );
        await client.query(
          "UPDATE prc_private.launches SET case_snapshot=jsonb_set(case_snapshot,'{teachingSession}',$1::jsonb) WHERE id=$2",
          [
            JSON.stringify({ id, name, code, position, total: ids.length }),
            launch.id,
          ],
        );
        await client.query(
          "INSERT INTO prc_private.teaching_session_cases(session_id,position,launch_id) VALUES($1,$2,$3)",
          [id, position, launch.id],
        );
      }
      await client.query("COMMIT");
      return send({ id, code }, 201);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  if (isSessionCode && method === "GET") {
    const found = (
      await pool.query<TeachingSessionRow>(
        "SELECT * FROM prc_private.teaching_sessions WHERE code=$1",
        [joinCode],
      )
    ).rows[0];
    if (!found) return undefined;
    const principal = await getPrincipal(
      new Request(new URL("/api/participant/response", request.url), {
        headers: request.headers,
      }),
    );
    const canResume =
      principal?.kind === "participant" &&
      principal.teachingSessionId === found.id;
    const metadata = (
      await pool.query(
        "SELECT u.username AS teacher_name,(SELECT count(*)::int FROM prc_private.teaching_session_cases WHERE session_id=$1) AS case_count FROM prc_private.users u WHERE u.id=$2",
        [found.id, found.owner_id],
      )
    ).rows[0];
    return send({
      canResume,
      ...(canResume ? { pseudonym: principal.pseudonym } : {}),
      teacherName: metadata?.teacher_name,
      caseCount: metadata?.case_count ?? 1,
      deliveryMode: found.delivery_mode ?? "synchronous",
      teachingSessionId: found.id,
      launchId: found.id,
      name: found.name,
      role: found.role,
      status: found.status === "open" ? "open" : "closed",
      scenario: "",
      instructions: "",
      diagnostics: [],
      observations: [],
    });
  }
  const join = path.match(/^\/api\/teaching-sessions\/([^/]+)\/join$/);
  if (join && method === "POST") {
    const input = await body(request),
      id = segment(join[1]);
    const pseudonym = stringValue(input.pseudonym, "Nom ou pseudonyme", 100);
    const joinKey = stringValue(input.joinKey, "Clé de reprise", 100);
    if (
      !pseudonym ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        joinKey,
      )
    )
      fail(400, "Indiquez votre nom et une clé de reprise valide.");
    const previous = await getPrincipal(
      new Request(new URL("/api/participant/response", request.url), {
        headers: request.headers,
      }),
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const session = (
        await client.query<TeachingSessionRow>(
          "SELECT * FROM prc_private.teaching_sessions WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!session || session.code !== normalizeAccessCode(String(input.code)))
        fail(404, "Code de séance invalide.");
      let member = (
        await client.query(
          "SELECT * FROM prc_private.teaching_members WHERE session_id=$1 AND (join_key_hash=$2 OR id=$3)",
          [
            id,
            hashToken(joinKey),
            previous?.kind === "participant" &&
            previous.teachingSessionId === id
              ? previous.teachingMemberId
              : null,
          ],
        )
      ).rows[0];
      if (!member) {
        if (session.status !== "open")
          fail(
            409,
            "Cette séance est terminée. Seuls les participants déjà inscrits peuvent reprendre leur bilan.",
          );
        member = (
          await client.query(
            "INSERT INTO prc_private.teaching_members(id,session_id,pseudonym,join_key_hash) VALUES($1,$2,$3,$4) RETURNING *",
            [newId(), id, pseudonym, hashToken(joinKey)],
          )
        ).rows[0];
        for (const c of await teachingCases(id, client)) {
          const participantId = newId();
          await client.query(
            "INSERT INTO prc_private.participants(id,launch_id,pseudonym,role,teaching_member_id) VALUES($1,$2,$3,$4,$5)",
            [participantId, c.id, pseudonym, session.role, member.id],
          );
          await client.query(
            "INSERT INTO prc_private.responses(participant_id,launch_id,state) VALUES($1,$2,'draft')",
            [participantId, c.id],
          );
        }
      }
      const rawToken = token(),
        csrfToken = token(),
        lifetime =
          session.delivery_mode === "asynchronous" ? 30 * 86400 : 43200;
      await client.query(
        "INSERT INTO prc_private.sessions(token_hash,teaching_member_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+$4*interval '1 second')",
        [hashToken(rawToken), member.id, csrfToken, lifetime],
      );
      await client.query("COMMIT");
      return send({ csrfToken }, 200, {
        "set-cookie": cookieHeader(
          rawToken,
          lifetime,
          "prc_participant_session",
        ),
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  if (path === "/api/participant/teaching-session" && method === "GET") {
    const participant = await requireParticipant(request);
    if (!participant.teachingSessionId) return send({ session: null });
    const session = (
      await pool.query<TeachingSessionRow>(
        "SELECT * FROM prc_private.teaching_sessions WHERE id=$1",
        [participant.teachingSessionId],
      )
    ).rows[0];
    const cases = await teachingCases(session.id);
    const member = (
      await pool.query(
        "SELECT * FROM prc_private.teaching_members WHERE id=$1",
        [participant.teachingMemberId],
      )
    ).rows[0];
    const asynchronous = session.delivery_mode === "asynchronous";
    const position = asynchronous
      ? member.current_position
      : session.current_position;
    const finished =
      session.status === "finished" || (asynchronous && !!member.finished_at);
    const currentResponse = (
      await pool.query(
        "SELECT state FROM prc_private.responses WHERE participant_id=$1",
        [participant.id],
      )
    ).rows[0];
    return send({
      session: {
        id: session.id,
        name: session.name,
        status: finished ? "finished" : "open",
        deliveryMode: session.delivery_mode ?? "synchronous",
        currentSubmitted: currentResponse?.state === "submitted",
        groupFinished: session.status === "finished",
        role: session.role,
        position,
        total: cases.length,
        currentLaunchId: cases[position].id,
      },
      ...(finished
        ? {
            report: await teachingReport(session, participant.teachingMemberId),
          }
        : {}),
    });
  }
  const reviewMatch = path.match(
    /^\/api\/participant\/teaching-session\/cases\/(\d+)\/results$/,
  );
  if (reviewMatch && method === "GET") {
    const participant = await requireParticipant(request);
    if (!participant.teachingMemberId || !participant.teachingSessionId)
      fail(404, "Ce bilan de séance n’est pas accessible.");
    const position = Number(reviewMatch[1]);
    if (!Number.isSafeInteger(position)) fail(404, "Cas introuvable.");
    // Resolve this member's own copy, never the globally active case or another member ID.
    const found = await pool.query<LaunchRow & { response: JsonRecord }>(
      `SELECT l.*,to_jsonb(r) AS response FROM prc_private.teaching_session_cases c
       JOIN prc_private.launches l ON l.id=c.launch_id
       JOIN prc_private.participants p ON p.launch_id=l.id AND p.teaching_member_id=$2
       JOIN prc_private.responses r ON r.participant_id=p.id
       WHERE c.session_id=$1 AND c.position=$3`,
      [participant.teachingSessionId, participant.teachingMemberId, position],
    );
    const launch = found.rows[0];
    if (!launch) fail(404, "Cas introuvable dans votre séance.");
    const available =
      !launch.reveals.sessionSkipped &&
      (launch.role === "panel"
        ? launch.response.state === "submitted"
        : launch.status === "published" ||
          (launch.case_snapshot.studentWorkflow?.deliveryMode ===
            "asynchronous" &&
            launch.response.state === "submitted"));
    if (!available)
      fail(
        409,
        "Le corrigé de ce cas n’est pas encore disponible dans votre parcours.",
      );
    return send(await participantResultsData(launch, launch.response));
  }
  if (path === "/api/participant/teaching-session/next" && method === "POST") {
    const participant = await requireParticipant(request);
    const input = await body(request);
    if (!participant.teachingSessionId)
      fail(400, "Vous ne participez pas à une séance.");
    await asyncTeachingReady();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const session = await lockTeachingParticipant(client, participant);
      if (session?.delivery_mode !== "asynchronous")
        fail(409, "Le professeur guide cette séance synchrone.");
      const member = (
        await client.query(
          "SELECT * FROM prc_private.teaching_members WHERE id=$1",
          [participant.teachingMemberId],
        )
      ).rows[0];
      if (
        input.launchId !== participant.launchId ||
        input.expectedPosition !== member.current_position
      )
        fail(409, "Votre parcours a déjà avancé. Actualisez cette page.");
      const response = (
        await client.query(
          "SELECT state FROM prc_private.responses WHERE participant_id=$1",
          [participant.id],
        )
      ).rows[0];
      if (response?.state !== "submitted")
        fail(409, "Soumettez vos réponses avant de passer au cas suivant.");
      const cases = await teachingCases(session.id, client);
      const last = member.current_position === cases.length - 1;
      await client.query(
        "UPDATE prc_private.teaching_members SET current_position=current_position+$1,finished_at=CASE WHEN $2 THEN now() ELSE NULL END WHERE id=$3",
        [last ? 0 : 1, last, participant.teachingMemberId],
      );
      await client.query("COMMIT");
      return send({ advanced: true, finished: last });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  const detail = path.match(
    /^\/api\/teaching-sessions\/([^/]+)(?:\/(next|projection|archive|mode|finish|asynchronous))?$/,
  );
  if (detail) {
    const id = segment(detail[1]);
    const { teacher, session } = await ownedTeachingSession(request, id);
    if (method === "DELETE" && !detail[2]) {
      const input = await body(request);
      if (input.confirm !== true)
        fail(400, "Confirmez la suppression de la séance.");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await lockTeaching(client, id, teacher);
        const launchIds = locked.cases.map((c) => c.id);
        const shared = await client.query(
          "SELECT 1 FROM prc_private.references r JOIN prc_private.launches l ON l.reference_id=r.id WHERE r.launch_id=ANY($1::uuid[]) LIMIT 1",
          [launchIds],
        );
        if (shared.rowCount)
          fail(
            409,
            "Un corrigé de cette séance est utilisé par une activité. Archivez cette séance.",
          );
        await client.query(
          "DELETE FROM prc_private.references WHERE launch_id=ANY($1::uuid[])",
          [launchIds],
        );
        await client.query(
          "DELETE FROM prc_private.teaching_sessions WHERE id=$1",
          [id],
        );
        await client.query(
          "DELETE FROM prc_private.launches WHERE id=ANY($1::uuid[])",
          [launchIds],
        );
        await client.query("COMMIT");
        return send({ deleted: true });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    if (method === "GET" && (!detail[2] || detail[2] === "projection")) {
      const cases = await teachingCases(id);
      return send({
        id: session.id,
        name: session.name,
        code: session.code,
        role: session.role,
        status: session.status,
        deliveryMode: session.delivery_mode ?? "synchronous",
        currentPosition: session.current_position,
        archivedAt: session.archived_at,
        cases: cases.map((c) => ({
          id: c.id,
          name: c.case_snapshot.name,
          status: c.status,
          position: c.position,
          maximum: launchGrading(c).maximum,
          skipped: !!c.reveals.sessionSkipped,
        })),
        report: await teachingReport(
          session,
          detail[2] === "projection" ? "anonymous-projection" : undefined,
        ),
      });
    }
    if (method === "POST" && detail[2] === "asynchronous") {
      await asyncTeachingReady();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await lockTeaching(client, id, teacher);
        if (locked.session.role !== "students")
          fail(
            400,
            "Seule une séance étudiante peut être réutilisée dans ce parcours.",
          );
        const targetId = newId(),
          code = await publicCode(client, true),
          name = `${locked.session.name.slice(0, 145)} · Asynchrone`;
        await client.query(
          "INSERT INTO prc_private.teaching_sessions(id,owner_id,name,code,role,delivery_mode) VALUES($1,$2,$3,$4,'students','asynchronous')",
          [targetId, teacher.id, name, code],
        );
        for (const c of locked.cases) {
          const launchId = newId();
          const snapshot = {
            ...c.case_snapshot,
            sessionMode: "asynchronous",
            studentWorkflow: {
              ...c.case_snapshot.studentWorkflow!,
              deliveryMode: "asynchronous",
            },
            teachingSession: {
              id: targetId,
              name,
              code,
              position: c.position,
              total: locked.cases.length,
            },
          };
          await client.query(
            "INSERT INTO prc_private.launches(id,prc_id,owner_id,role,name,code,status,case_version,case_snapshot,reference_id,is_trial) VALUES($1,$2,$3,'students',$4,$5,'open',$6,$7::jsonb,$8,false)",
            [
              launchId,
              c.prc_id,
              c.owner_id,
              c.name,
              await publicCode(client),
              c.case_version,
              JSON.stringify(snapshot),
              c.reference_id,
            ],
          );
          await client.query(
            "INSERT INTO prc_private.teaching_session_cases(session_id,position,launch_id) VALUES($1,$2,$3)",
            [targetId, c.position, launchId],
          );
        }
        await client.query("COMMIT");
        return send({ id: targetId, code }, 201);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    if (method === "POST" && detail[2] === "next") {
      const input = await body(request),
        client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await lockTeaching(client, id, teacher),
          current = locked.cases[locked.session.current_position];
        if (
          input.expectedPosition !== locked.session.current_position ||
          locked.session.status !== "open"
        )
          fail(409, "La séance a déjà avancé. Actualisez avant de continuer.");
        if (locked.session.delivery_mode === "asynchronous")
          fail(
            409,
            "Les étudiants avancent individuellement dans cette séance.",
          );
        const skip = input.skipUnanswered === true;
        if (
          input.skipUnanswered !== undefined &&
          typeof input.skipUnanswered !== "boolean"
        )
          fail(400, "Le choix d’exclusion du cas est invalide.");
        if (skip) {
          const counts = await launchCounts(current.id, client);
          if (
            locked.session.role !== "students" ||
            current.status === "open" ||
            current.status === "published" ||
            counts.submissions !== 0
          )
            fail(
              409,
              "Seul un cas fermé sans aucune soumission peut être exclu de la note globale.",
            );
          await client.query(
            "UPDATE prc_private.launches SET reveals=jsonb_set(reveals,'{sessionSkipped}','true'::jsonb) WHERE id=$1",
            [current.id],
          );
        }
        if (
          current.status === "open" ||
          (locked.session.role === "students" &&
            current.status !== "published" &&
            !skip)
        )
          fail(
            409,
            locked.session.role === "students"
              ? "Fermez le cas, terminez la correction et publiez ses résultats avant de poursuivre."
              : "Fermez la collecte du cas avant de poursuivre.",
          );
        const last =
          locked.session.current_position === locked.cases.length - 1;
        await client.query(
          "UPDATE prc_private.teaching_sessions SET current_position=current_position+$1,status=CASE WHEN $2 THEN 'finished' ELSE status END,finished_at=CASE WHEN $2 THEN now() ELSE finished_at END WHERE id=$3",
          [last ? 0 : 1, last, id],
        );
        await client.query("COMMIT");
        return send({ advanced: true, finished: last });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    if (method === "POST" && ["mode", "finish"].includes(detail[2])) {
      await asyncTeachingReady();
      const input = request.body ? await body(request) : {},
        client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await lockTeaching(client, id, teacher);
        if (locked.session.status !== "open")
          fail(409, "Cette séance est terminée.");
        if (detail[2] === "mode") {
          if (
            (input.deliveryMode !== "synchronous" &&
              input.deliveryMode !== "asynchronous") ||
            locked.session.role !== "students"
          )
            fail(400, "Mode étudiant invalide.");
          const count = await client.query(
            "SELECT 1 FROM prc_private.teaching_members WHERE session_id=$1 LIMIT 1",
            [id],
          );
          if (
            count.rows.length ||
            locked.cases.some(
              (c) =>
                c.status !== "open" ||
                (c.reveals.liveSession &&
                  c.reveals.liveSession.phase !== "lobby"),
            )
          )
            fail(
              409,
              "Choisissez le mode avant l’arrivée des participants et le début de la présentation.",
            );
          for (const c of locked.cases) {
            const snapshot = {
              ...c.case_snapshot,
              sessionMode: input.deliveryMode,
              studentWorkflow: {
                ...c.case_snapshot.studentWorkflow!,
                deliveryMode: input.deliveryMode,
              },
            };
            const reveals = { ...c.reveals };
            if (input.deliveryMode === "asynchronous")
              delete reveals.liveSession;
            else reveals.liveSession = { phase: "lobby" };
            await client.query(
              "UPDATE prc_private.launches SET case_snapshot=$1::jsonb,reveals=$2::jsonb WHERE id=$3",
              [JSON.stringify(snapshot), JSON.stringify(reveals), c.id],
            );
          }
          await client.query(
            "UPDATE prc_private.teaching_sessions SET delivery_mode=$1 WHERE id=$2",
            [input.deliveryMode, id],
          );
        } else {
          if (locked.session.delivery_mode !== "asynchronous")
            fail(409, "Terminez la séance synchrone depuis son dernier cas.");
          for (const c of locked.cases)
            await client.query(
              "UPDATE prc_private.launches SET status='published',closed_at=COALESCE(closed_at,now()),published_at=COALESCE(published_at,now()) WHERE id=$1",
              [c.id],
            );
          await client.query(
            "UPDATE prc_private.teaching_sessions SET status='finished',finished_at=now() WHERE id=$1",
            [id],
          );
        }
        await client.query("COMMIT");
        return send({ updated: true });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    if (method === "POST" && detail[2] === "archive") {
      if (session.status !== "finished")
        fail(409, "Terminez la séance avant de l’archiver.");
      const input = request.body ? await body(request) : {};
      if (input.archived !== undefined && typeof input.archived !== "boolean")
        fail(400, "Le choix d’archivage est invalide.");
      const archived = input.archived !== false;
      await pool.query(
        "UPDATE prc_private.teaching_sessions SET archived_at=CASE WHEN $2 THEN now() ELSE NULL END WHERE id=$1",
        [id, archived],
      );
      return send({ archived });
    }
  }
  fail(404, "Cette action de séance est introuvable.");
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const match = (pattern: RegExp) => path.match(pattern);

  if (method === "GET" && path.endsWith("/healthz"))
    return send({ status: "ok" });
  if (method === "GET" && path === "/api/demo-case")
    return send({ name: "Toux", scenario: publicDemoScenario });
  if (method === "GET" && path === "/api/participant/resume") {
    const participant = await getPrincipal(request);
    if (participant?.kind !== "participant") return send({ available: false });
    const launch = (
      await pool.query<LaunchRow>(
        "SELECT * FROM prc_private.launches WHERE id=$1",
        [participant.launchId],
      )
    ).rows[0];
    if (!launch) return send({ available: false });
    return send({
      available: true,
      name: launch.case_snapshot.teachingSession?.name ?? launch.name,
      pseudonym: participant.pseudonym,
      role: participant.role,
      isTrial: launch.is_trial,
    });
  }

  if (
    !["GET", "HEAD", "OPTIONS"].includes(method) &&
    !sameOriginMutationAllowed(request)
  ) {
    fail(403, "La requête doit provenir de cette application.");
  }

  // Resolve identities before taking a transaction client: a whole room can check in together.
  const attendanceTeacher = path.startsWith("/api/attendance/")
    ? await requireTeacher(request)
    : undefined;
  const attendanceParticipant =
    path === "/api/participant/attendance"
      ? await requireParticipant(request)
      : undefined;
  const attendanceResponse = await handleAttendance(request, {
    teacher: async (scope, client) => {
      const teacher = attendanceTeacher;
      if (!teacher) fail(401, "Connexion enseignante requise.");
      if (scope.kind === "teaching-sessions") {
        const { session } = await lockTeaching(client, scope.id, teacher);
        return {
          scope,
          teacherId: teacher.id,
          available:
            session.role === "students" &&
            session.delivery_mode !== "asynchronous",
          finished: session.status === "finished",
          endedAt: session.finished_at ?? null,
        };
      }
      const launch = (await lockManagedLaunch(client, scope.id, teacher.id))
        .rows[0];
      if (!launch) fail(404, "Collecte introuvable.");
      if (launch.case_snapshot.teachingSession)
        fail(
          409,
          "Les présences de ce cas se gèrent avec la feuille commune de sa séance.",
        );
      return {
        scope,
        teacherId: teacher.id,
        available:
          launch.role === "students" &&
          !launch.is_trial &&
          (launch.case_snapshot.studentWorkflow?.deliveryMode ??
            launch.case_snapshot.sessionMode ??
            "synchronous") === "synchronous",
        finished: launch.status !== "open",
        endedAt:
          launch.closed_at?.toISOString() ??
          launch.published_at?.toISOString() ??
          null,
      };
    },
    participant: async (client) => {
      const participant = attendanceParticipant;
      if (!participant) fail(401, "Rejoignez d’abord cette activité.");
      if (participant.teachingSessionId) {
        if (!participant.teachingMemberId)
          fail(401, "Reprenez votre participation avec le code de la séance.");
        const session = (
          await client.query<TeachingSessionRow>(
            "SELECT * FROM prc_private.teaching_sessions WHERE id=$1 FOR SHARE",
            [participant.teachingSessionId],
          )
        ).rows[0];
        if (!session) fail(404, "Séance introuvable.");
        return {
          scope: { kind: "teaching-sessions", id: session.id },
          memberId: participant.teachingMemberId,
          available:
            session.role === "students" &&
            session.delivery_mode !== "asynchronous",
          finished: session.status === "finished",
          endedAt: session.finished_at ?? null,
        };
      }
      const launch = (
        await client.query<LaunchRow>(
          "SELECT * FROM prc_private.launches WHERE id=$1 FOR SHARE",
          [participant.launchId],
        )
      ).rows[0];
      if (!launch) fail(404, "Collecte introuvable.");
      return {
        scope: { kind: "launches", id: launch.id },
        participantId: participant.id,
        available:
          launch.role === "students" &&
          !launch.is_trial &&
          (launch.case_snapshot.studentWorkflow?.deliveryMode ??
            launch.case_snapshot.sessionMode ??
            "synchronous") === "synchronous",
        finished: launch.status !== "open",
        endedAt:
          launch.closed_at?.toISOString() ??
          launch.published_at?.toISOString() ??
          null,
      };
    },
  });
  if (attendanceResponse) return attendanceResponse;
  const teachingResponse = await handleTeaching(request);
  if (teachingResponse) return teachingResponse;

  if (path === "/api/demo") fail(410, "La démonstration a été retirée.");

  if (method === "POST" && path === "/api/auth/login") {
    const input = await body(request);
    const username = stringValue(input.username, "Nom d’utilisateur", 80);
    const password = passwordValue(input.password, "Mot de passe");
    const limit = await enforceLoginLimit(request, username);
    if (!limit.allowed)
      fail(429, "Trop de tentatives. Réessayez dans quelques minutes.");
    const result = await pool.query(
      `SELECT id, username, role, active, must_change_password, password_hash
         FROM prc_private.users WHERE lower(username) = lower($1)`,
      [username],
    );
    const user = result.rows[0];
    const verified = await verifyPassword(password, user?.password_hash);
    if (!user || !user.active || !verified) {
      await recordFailedLogin(limit.key);
      fail(401, "Nom d’utilisateur ou mot de passe invalide.");
    }
    await clearLoginLimit(limit.key);
    // Keep the working login flow; recheck credentials atomically before issuing
    // a session so a simultaneous reset/deactivation cannot revive old access.
    const client = await pool.connect();
    let session;
    try {
      await client.query("BEGIN");
      const current = await client.query(
        "SELECT id FROM prc_private.users WHERE id=$1 AND active=true AND password_hash=$2 FOR UPDATE",
        [user.id, user.password_hash],
      );
      if (!current.rowCount)
        fail(
          401,
          "Les accès ont changé. Reconnectez-vous avec votre mot de passe actuel.",
        );
      session = await createTeacherSession(user.id, client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return send(
      {
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          active: user.active,
          mustChangePassword: user.must_change_password,
          createdAt: new Date().toISOString(),
        },
        csrfToken: session.csrfToken,
      },
      200,
      cookieHeaders(session.cookie),
    );
  }

  if (method === "POST" && path === "/api/auth/logout") {
    const rawToken = readSessionCookie(request);
    if (rawToken)
      await pool.query(
        "DELETE FROM prc_private.sessions WHERE token_hash = $1",
        [hashToken(rawToken)],
      );
    return send({ ok: true }, 200, cookieHeaders(expiredCookieHeader()));
  }

  if (method === "GET" && path === "/api/auth/me") {
    const principal = await getPrincipal(request);
    if (!principal || principal.kind !== "teacher")
      fail(401, "Connexion requise.");
    const result = await pool.query(
      "SELECT created_at FROM prc_private.users WHERE id = $1",
      [principal.id],
    );
    return send({
      user: {
        id: principal.id,
        username: principal.username,
        role: principal.role,
        active: principal.active,
        mustChangePassword: principal.mustChangePassword,
        createdAt: result.rows[0]?.created_at ?? new Date().toISOString(),
      },
      csrfToken: principal.csrfToken,
    });
  }

  if (method === "POST" && path === "/api/auth/change-password") {
    const principal = await getPrincipal(request);
    if (!principal || principal.kind !== "teacher")
      fail(401, "Connexion requise.");
    const input = await body(request);
    const currentPassword = passwordValue(
      input.currentPassword,
      "Mot de passe actuel",
    );
    const newPassword = passwordValue(
      input.newPassword,
      "Nouveau mot de passe",
    );
    if (newPassword.length < 12)
      fail(
        400,
        "Le nouveau mot de passe doit contenir au moins 12 caractères.",
      );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        "SELECT password_hash,active,must_change_password FROM prc_private.users WHERE id=$1 FOR UPDATE",
        [principal.id],
      );
      const session = await client.query(
        "SELECT 1 FROM prc_private.sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
        [principal.sessionHash, principal.id],
      );
      if (!found.rows[0]?.active || !session.rowCount)
        fail(401, "Cette session a été invalidée. Reconnectez-vous.");
      if (!(await verifyPassword(currentPassword, found.rows[0].password_hash)))
        fail(401, "Mot de passe actuel invalide.");
      if (found.rows[0].must_change_password && newPassword === currentPassword)
        fail(
          400,
          "Choisissez un mot de passe différent du mot de passe provisoire.",
        );
      await client.query(
        "UPDATE prc_private.users SET password_hash=$1,must_change_password=false,temporary_password_ciphertext=NULL WHERE id=$2",
        [await passwordHash(newPassword), principal.id],
      );
      await client.query(
        "DELETE FROM prc_private.sessions WHERE user_id=$1 AND token_hash<>$2",
        [principal.id, principal.sessionHash],
      );
      await client.query("COMMIT");
      return send({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (path === "/api/teachers" && method === "GET") {
    await requireTeacher(request, true);
    const result = await pool.query(
      `SELECT id, username, role, active, must_change_password, created_at,
         (temporary_password_ciphertext IS NOT NULL) AS has_temporary_password
       FROM prc_private.users ORDER BY created_at`,
    );
    return send(
      result.rows.map((row) => ({
        id: row.id,
        username: row.username,
        role: row.role,
        active: row.active,
        mustChangePassword: row.must_change_password,
        createdAt: row.created_at,
        hasTemporaryPassword: row.has_temporary_password,
      })),
    );
  }

  if (path === "/api/teachers" && method === "POST") {
    await requireTeacher(request, true);
    const input = await body(request);
    const username = stringValue(input.username, "Nom d’utilisateur", 80);
    const password = passwordValue(input.password, "Mot de passe");
    if (username.length < 3 || password.length < 12) {
      fail(
        400,
        "Le nom d’utilisateur doit contenir trois caractères et le mot de passe douze.",
      );
    }
    const result = await pool.query(
      `INSERT INTO prc_private.users(id, username, role, password_hash, active, must_change_password, temporary_password_ciphertext)
       VALUES ($1, $2, 'teacher', $3, true, true, $4)
       RETURNING id, username, role, active, must_change_password, created_at`,
      [
        newId(),
        username,
        await passwordHash(password),
        encryptTemporaryPassword(password),
      ],
    );
    const row = result.rows[0];
    return send(
      {
        id: row.id,
        username: row.username,
        role: row.role,
        active: row.active,
        mustChangePassword: row.must_change_password,
        createdAt: row.created_at,
      },
      201,
    );
  }

  const temporaryPasswordMatch = match(
    /^\/api\/teachers\/([^/]+)\/temporary-password$/,
  );
  if (temporaryPasswordMatch && method === "POST") {
    await requireTeacher(request, true);
    const result = await pool.query(
      `SELECT temporary_password_ciphertext FROM prc_private.users
       WHERE id=$1 AND role='teacher' AND must_change_password
         AND temporary_password_ciphertext IS NOT NULL`,
      [segment(temporaryPasswordMatch[1])],
    );
    if (!result.rows[0]) fail(404, "Aucun mot de passe provisoire disponible.");
    return send({
      password: decryptTemporaryPassword(
        result.rows[0].temporary_password_ciphertext,
      ),
    });
  }

  const teacherMatch = match(/^\/api\/teachers\/([^/]+)$/);
  if (teacherMatch && method === "PATCH") {
    const actor = await requireTeacher(request, true);
    const teacherId = segment(teacherMatch[1]);
    const input = await body(request);
    if (teacherId === actor.id && input.active === false) {
      fail(400, "L’administratrice ne peut pas désactiver son propre compte.");
    }
    const updates: string[] = [];
    const values: unknown[] = [];
    if (typeof input.active === "boolean") {
      values.push(input.active);
      updates.push(`active = $${values.length}`);
    }
    if (input.password !== undefined) {
      const password = passwordValue(input.password, "Mot de passe");
      if (password.length < 12)
        fail(400, "Le mot de passe doit contenir au moins 12 caractères.");
      values.push(await passwordHash(password));
      updates.push(`password_hash = $${values.length}`);
      updates.push("must_change_password = true");
      values.push(encryptTemporaryPassword(password));
      updates.push(
        `temporary_password_ciphertext = CASE WHEN role = 'teacher' THEN $${values.length}::text END`,
      );
    }
    if (!updates.length) fail(400, "Aucune modification à enregistrer.");
    values.push(teacherId);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const users = await client.query(
        "SELECT id,active,role,must_change_password FROM prc_private.users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
        [[actor.id, teacherId]],
      );
      const lockedActor = users.rows.find((row) => row.id === actor.id);
      const actorSession = await client.query(
        "SELECT 1 FROM prc_private.sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
        [actor.sessionHash, actor.id],
      );
      if (
        !lockedActor?.active ||
        lockedActor.role !== "admin" ||
        lockedActor.must_change_password ||
        !actorSession.rowCount
      )
        fail(403, "Votre accès administrateur a changé. Reconnectez-vous.");
      const result = await client.query(
        `UPDATE prc_private.users SET ${updates.join(", ")} WHERE id=$${values.length} RETURNING id,username,role,active,must_change_password,created_at`,
        values,
      );
      const row = result.rows[0];
      if (!row) fail(404, "Compte enseignant introuvable.");
      if (!row.active || input.password !== undefined)
        await client.query(
          "DELETE FROM prc_private.sessions WHERE user_id=$1",
          [teacherId],
        );
      await client.query("COMMIT");
      return send({
        id: row.id,
        username: row.username,
        role: row.role,
        active: row.active,
        mustChangePassword: row.must_change_password,
        createdAt: row.created_at,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (method === "GET" && path === "/api/workspace/summary") {
    const teacher = await requireTeacher(request);
    const result = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM prc_private.prcs WHERE prc_private.can_access_prc(id,$1) AND archived_at IS NULL AND NOT is_demo) AS prc_count,
         (SELECT count(*)::int FROM prc_private.launches l JOIN prc_private.prcs p ON p.id=l.prc_id
           WHERE prc_private.can_manage_launch(l.id,$1) AND l.status='open' AND NOT l.is_trial AND NOT p.is_demo) AS active_count,
         (SELECT count(*)::int FROM prc_private.participants a JOIN prc_private.launches l ON l.id=a.launch_id
           JOIN prc_private.prcs p ON p.id=l.prc_id WHERE prc_private.can_manage_launch(l.id,$1) AND NOT l.is_trial AND NOT p.is_demo) AS participant_count,
         (SELECT count(*)::int FROM prc_private.responses r JOIN prc_private.launches l ON l.id=r.launch_id
           JOIN prc_private.prcs p ON p.id=l.prc_id WHERE prc_private.can_manage_launch(l.id,$1) AND r.state='submitted' AND NOT l.is_trial AND NOT p.is_demo) AS submission_count`,
      [teacher.id],
    );
    const recent = await pool.query<LaunchRow>(
      `SELECT l.* FROM prc_private.launches l JOIN prc_private.prcs p ON p.id=l.prc_id
       WHERE prc_private.can_manage_launch(l.id,$1) AND NOT l.is_trial AND NOT p.is_demo ORDER BY l.created_at DESC LIMIT 5`,
      [teacher.id],
    );
    const recentLaunches = await Promise.all(
      recent.rows.map(async (row) =>
        mapLaunch(row, await launchCounts(row.id)),
      ),
    );
    const active = await pool.query<LaunchRow>(
      `SELECT l.* FROM prc_private.launches l JOIN prc_private.prcs p ON p.id=l.prc_id WHERE prc_private.can_manage_launch(l.id,$1) AND l.status='open' AND NOT l.is_trial AND NOT p.is_demo ORDER BY l.created_at DESC LIMIT 10`,
      [teacher.id],
    );
    const activeLaunches = await Promise.all(
      active.rows.map(async (row) =>
        mapLaunch(row, await launchCounts(row.id)),
      ),
    );
    return send({
      prcCount: result.rows[0].prc_count,
      activeLaunchCount: result.rows[0].active_count,
      participantCount: result.rows[0].participant_count,
      submissionCount: result.rows[0].submission_count,
      recentLaunches,
      activeLaunches,
    });
  }

  if (method === "GET" && path === "/api/prcs") {
    const teacher = await requireTeacher(request);
    const query = (url.searchParams.get("q") ?? "").trim().slice(0, 160);
    const archived = url.searchParams.get("archived") === "true";
    const result = await pool.query(
      `SELECT p.id,p.extended_requirements,p.current_version,p.updated_at,p.archived_at,p.is_demo,p.owner_id,
          (SELECT username FROM prc_private.users WHERE id=p.owner_id) AS owner_username,
          p.owner_id=$1 AS is_owner, prc_private.can_access_prc(p.id,$1,true) AS can_manage_sessions,
          (SELECT count(*)::int FROM prc_private.prc_collaborators c WHERE c.prc_id=p.id) AS collaborator_count, v.*,
          (SELECT count(*)::int FROM prc_private.launches l WHERE l.prc_id=p.id AND NOT l.is_trial AND prc_private.can_manage_launch(l.id,$1)) AS launch_count
         FROM prc_private.prcs p JOIN prc_private.prc_versions v ON v.prc_id=p.id AND v.version=p.current_version
        WHERE prc_private.can_access_prc(p.id,$1) AND (p.archived_at IS NOT NULL)=$2 AND ($3='' OR v.name ILIKE '%' || $3 || '%' OR v.scenario ILIKE '%' || $3 || '%')
        ORDER BY p.updated_at DESC`,
      [teacher.id, archived, query],
    );
    return send(
      await Promise.all(
        result.rows.map(async (row) => ({
          ...mapPrc({
            ...row,
            id: row.prc_id,
            status: missingCase(row).length ? "draft" : "ready",
          }),
          archived: !!row.archived_at,
          isDemo: row.is_demo,
          extendedRequirements: row.extended_requirements,
          workflow: {
            ...(await workflowFor(row.prc_id, row.current_version, row)),
            ...(!row.can_manage_sessions ? { panelLaunchId: null } : {}),
          },
        })),
      ),
    );
  }

  const duplicateMatch = match(/^\/api\/prcs\/([^/]+)\/duplicate$/);
  if (duplicateMatch && method === "POST") {
    const teacher = await requireTeacher(request);
    const source = await pool.query(
      `SELECT v.* FROM prc_private.prcs p JOIN prc_private.prc_versions v ON v.prc_id=p.id AND v.version=p.current_version WHERE p.id=$1 AND prc_private.can_access_prc(p.id,$2)`,
      [segment(duplicateMatch[1]), teacher.id],
    );
    if (!source.rows[0]) fail(404, "PRC introuvable.");
    const row = source.rows[0];
    const id = newId();
    await pool.query(
      `WITH new_prc AS (INSERT INTO prc_private.prcs(id,owner_id) VALUES($1,$2))
       INSERT INTO prc_private.prc_versions(prc_id,version,name,scenario,instructions,diagnostics,observations)
       VALUES($1,1,$3,$4,$5,$6::jsonb,$7::jsonb)`,
      [
        id,
        teacher.id,
        `${row.name} — copie`,
        row.scenario,
        row.instructions,
        JSON.stringify(row.diagnostics),
        JSON.stringify(row.observations),
      ],
    );
    return send(
      {
        id,
        name: `${row.name} — copie`,
        version: 1,
        archived: false,
        isDemo: false,
      },
      201,
    );
  }

  const trialMatch = match(/^\/api\/prcs\/([^/]+)\/trial$/);
  if (trialMatch && method === "POST") {
    const launch = await createLaunch(
      request,
      segment(trialMatch[1]),
      {},
      true,
    );
    const rawToken = randomBytesBase64();
    await pool.query(
      "INSERT INTO prc_private.invitations(id,launch_id,name,token_hash) VALUES($1,$2,$3,$4)",
      [newId(), launch.id, "Essai enseignant", hashToken(rawToken)],
    );
    const base =
      process.env.APP_BASE_URL?.replace(/\/$/, "") ??
      new URL(request.url).origin;
    return send(
      {
        launch: mapLaunch(launch),
        code: launch.code,
        invitationUrl: `${base}/join/${launch.code}?invite=${encodeURIComponent(rawToken)}`,
      },
      201,
    );
  }

  const collaboratorsMatch = match(
    /^\/api\/prcs\/([^/]+)\/collaborators(?:\/([^/]+))?$/,
  );
  if (collaboratorsMatch) {
    const teacher = await requireTeacher(request);
    const prcId = segment(collaboratorsMatch[1]);
    if (method === "GET" && !collaboratorsMatch[2]) {
      const prc = await pool.query(
        "SELECT p.owner_id,u.username FROM prc_private.prcs p JOIN prc_private.users u ON u.id=p.owner_id WHERE p.id=$1 AND prc_private.can_access_prc(p.id,$2)",
        [prcId, teacher.id],
      );
      if (!prc.rows[0]) fail(404, "PRC introuvable.");
      const members = await pool.query(
        "SELECT u.id,u.username,u.active,c.can_manage_sessions FROM prc_private.prc_collaborators c JOIN prc_private.users u ON u.id=c.user_id WHERE c.prc_id=$1 ORDER BY lower(u.username)",
        [prcId],
      );
      return send({
        owner: { id: prc.rows[0].owner_id, username: prc.rows[0].username },
        canShare: prc.rows[0].owner_id === teacher.id,
        collaborators: members.rows.map((row) => ({
          id: row.id,
          username: row.username,
          active: row.active,
          manageSessions: row.can_manage_sessions,
        })),
      });
    }
    if (
      (method === "POST" && !collaboratorsMatch[2]) ||
      (method === "DELETE" && collaboratorsMatch[2])
    ) {
      const input = method === "POST" ? await body(request) : {};
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await lockPrcAccess(client, prcId, teacher.id);
        const prc = await client.query(
          "SELECT owner_id FROM prc_private.prcs WHERE id=$1",
          [prcId],
        );
        if (prc.rows[0].owner_id !== teacher.id)
          fail(403, "Seul le propriétaire peut gérer le partage de ce PRC.");
        if (method === "POST") {
          const username = stringValue(
            input.username,
            "Identifiant du professeur",
            80,
          );
          if (
            input.manageSessions !== undefined &&
            typeof input.manageSessions !== "boolean"
          )
            fail(400, "Le droit de gestion des séances est invalide.");
          const target = await client.query(
            "SELECT id,username FROM prc_private.users WHERE lower(username)=lower($1) AND active AND role IN ('teacher','admin')",
            [username],
          );
          if (!target.rows[0])
            fail(
              404,
              "Compte enseignant actif introuvable. Utilisez son identifiant PRC.",
            );
          if (target.rows[0].id === teacher.id)
            fail(400, "Vous êtes déjà propriétaire de ce PRC.");
          await client.query(
            "INSERT INTO prc_private.prc_collaborators(prc_id,user_id,can_manage_sessions,added_by) VALUES($1,$2,$3,$4) ON CONFLICT(prc_id,user_id) DO UPDATE SET can_manage_sessions=EXCLUDED.can_manage_sessions",
            [
              prcId,
              target.rows[0].id,
              input.manageSessions === true,
              teacher.id,
            ],
          );
          await client.query("COMMIT");
          return send({
            id: target.rows[0].id,
            username: target.rows[0].username,
            manageSessions: input.manageSessions === true,
          });
        }
        const targetId = segment(collaboratorsMatch[2]);
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            targetId,
          )
        )
          fail(400, "Identifiant enseignant invalide.");
        await client.query(
          "DELETE FROM prc_private.prc_collaborators WHERE prc_id=$1 AND user_id=$2",
          [prcId, targetId],
        );
        await client.query("COMMIT");
        return send({ removed: true });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  }

  if (method === "POST" && path === "/api/prcs") {
    const teacher = await requireTeacher(request);
    const value = safePrcInput(await body(request));
    value.extended_requirements = true;
    const prcId = newId();
    await pool.query(
      `WITH new_prc AS (
        INSERT INTO prc_private.prcs(id, owner_id, extended_requirements) VALUES ($1, $2, true)
      )
      INSERT INTO prc_private.prc_versions
        (prc_id, version, name, scenario, instructions, diagnostics, observations)
      VALUES ($1, 1, $3, $4, $5, $6::jsonb, $7::jsonb)`,
      [
        prcId,
        teacher.id,
        value.name,
        value.scenario,
        value.instructions,
        JSON.stringify(value.diagnostics),
        JSON.stringify(value.observations),
      ],
    );
    return send(
      {
        id: prcId,
        name: value.name,
        scenario: value.scenario,
        status: isComplete(value) ? "ready" : "draft",
        version: 1,
        updatedAt: new Date().toISOString(),
        launchCount: 0,
        instructions: value.instructions,
        diagnostics: value.diagnostics,
        observations: value.observations,
      },
      201,
    );
  }

  const prcMatch = match(/^\/api\/prcs\/([^/]+)$/);
  if (prcMatch && method === "GET") {
    const teacher = await requireTeacher(request);
    const prcId = segment(prcMatch[1]);
    const result = await pool.query(
      `SELECT p.id, p.extended_requirements, p.current_version, p.updated_at, p.archived_at, p.is_demo, p.owner_id,
          (SELECT username FROM prc_private.users WHERE id=p.owner_id) AS owner_username,
          p.owner_id=$2 AS is_owner, prc_private.can_access_prc(p.id,$2,true) AS can_manage_sessions,
          (SELECT count(*)::int FROM prc_private.prc_collaborators c WHERE c.prc_id=p.id) AS collaborator_count, v.*
         FROM prc_private.prcs p
         JOIN prc_private.prc_versions v ON v.prc_id = p.id AND v.version = p.current_version
        WHERE p.id = $1 AND prc_private.can_access_prc(p.id,$2)`,
      [prcId, teacher.id],
    );
    const row = result.rows[0];
    if (!row) fail(404, "PRC introuvable.");
    const value: CaseData = {
      extended_requirements: row.extended_requirements,
      name: row.name,
      scenario: row.scenario,
      instructions: row.instructions,
      diagnostics: row.diagnostics,
      observations: row.observations,
    };
    const launches = await pool.query<LaunchRow>(
      "SELECT * FROM prc_private.launches WHERE prc_id=$1 AND prc_private.can_manage_launch(id,$2) ORDER BY created_at DESC",
      [prcId, teacher.id],
    );
    return send({
      ...mapPrc({
        ...row,
        status: missingCase(value).length ? "draft" : "ready",
      }),
      instructions: value.instructions,
      diagnostics: value.diagnostics,
      observations: value.observations,
      archived: !!row.archived_at,
      isDemo: row.is_demo,
      extendedRequirements: row.extended_requirements,
      workflow: {
        ...(await workflowFor(prcId, row.current_version, value)),
        ...(!row.can_manage_sessions ? { panelLaunchId: null } : {}),
      },
      launches: launches.rows.map((launch) => mapLaunch(launch)),
    });
  }

  if (prcMatch && method === "DELETE") {
    const teacher = await requireTeacher(request);
    const input = await body(request);
    if (input.confirm !== true)
      fail(
        400,
        "Confirmez la suppression définitive du PRC et de ses activités.",
      );
    const prcId = segment(prcMatch[1]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`prc-demo:${teacher.id}`],
      );
      // Serialize deletion with content edits, sharing and new launches.
      const owned = await client.query(
        "SELECT id FROM prc_private.prcs WHERE id=$1 AND owner_id=$2 FOR UPDATE",
        [prcId, teacher.id],
      );
      if (!owned.rows[0]) fail(404, "PRC introuvable.");
      if (
        (
          await client.query(
            "SELECT to_regclass('prc_private.teaching_session_cases') IS NOT NULL AS ready",
          )
        ).rows[0].ready
      ) {
        const used = await client.query(
          "SELECT 1 FROM prc_private.teaching_session_cases c JOIN prc_private.launches l ON l.id=c.launch_id WHERE l.prc_id=$1 LIMIT 1",
          [prcId],
        );
        if (used.rows[0])
          fail(
            409,
            "Ce PRC fait partie d’une séance conservée. Archivez-le pour préserver les réponses et le bilan de cette séance.",
          );
      }
      await client.query(
        "DELETE FROM prc_private.demo_installations WHERE prc_id=$1",
        [prcId],
      );
      // Student launches reference their panel's correction: break that link
      // before removing corrections, then delete the complete activity tree.
      await client.query(
        "UPDATE prc_private.launches SET reference_id=NULL WHERE prc_id=$1",
        [prcId],
      );
      await client.query(
        "DELETE FROM prc_private.references WHERE launch_id IN (SELECT id FROM prc_private.launches WHERE prc_id=$1)",
        [prcId],
      );
      await client.query("DELETE FROM prc_private.launches WHERE prc_id=$1", [
        prcId,
      ]);
      await client.query("DELETE FROM prc_private.prcs WHERE id=$1", [prcId]);
      // Foreign keys also remove versions, collaborators, invitations,
      // participants, responses and the deleted participants' sessions.
      await client.query("COMMIT");
      return send({ id: prcId, deleted: true });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (prcMatch && method === "PATCH") {
    const teacher = await requireTeacher(request);
    const input = await body(request);
    if (typeof input.archived !== "boolean")
      fail(400, "Le statut d’archivage est invalide.");
    const result = await pool.query(
      "UPDATE prc_private.prcs SET archived_at=CASE WHEN $1 THEN clock_timestamp() ELSE NULL END, updated_at=clock_timestamp() WHERE id=$2 AND owner_id=$3 RETURNING id",
      [input.archived, segment(prcMatch[1]), teacher.id],
    );
    if (!result.rows[0]) fail(404, "PRC introuvable.");
    return send({ id: result.rows[0].id, archived: input.archived });
  }

  if (prcMatch && method === "PUT") {
    const teacher = await requireTeacher(request);
    const prcId = segment(prcMatch[1]);
    const input = await body(request);
    let value = safePrcInput(input);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockPrcAccess(client, prcId, teacher.id);
      const existing = await client.query(
        `SELECT p.extended_requirements, p.current_version, EXISTS (SELECT 1 FROM prc_private.prc_collaborators c WHERE c.prc_id=p.id) AS is_shared, v.name, v.scenario, v.instructions, v.diagnostics, v.observations
           FROM prc_private.prcs p
           JOIN prc_private.prc_versions v ON v.prc_id = p.id AND v.version = p.current_version
          WHERE p.id = $1 AND prc_private.can_access_prc(p.id,$2) FOR UPDATE OF p`,
        [prcId, teacher.id],
      );
      if (!existing.rows[0]) fail(404, "PRC introuvable.");
      const prior = existing.rows[0];
      value.extended_requirements = prior.extended_requirements;
      if (
        (prior.is_shared || input.version !== undefined) &&
        (!Number.isInteger(input.version) ||
          input.version !== Number(prior.current_version))
      )
        fail(
          409,
          "Ce PRC a été modifié ailleurs. Rechargez sa version récente avant d’enregistrer.",
        );
      value = preserveDiagnosticIds(value, prior.diagnostics);
      const clinicalChanged =
        prior.name !== value.name ||
        prior.scenario !== value.scenario ||
        prior.instructions !== value.instructions ||
        JSON.stringify(prior.diagnostics) !==
          JSON.stringify(value.diagnostics) ||
        JSON.stringify(prior.observations) !==
          JSON.stringify(value.observations);
      let version = Number(prior.current_version);
      if (clinicalChanged) {
        version++;
        await client.query(
          `INSERT INTO prc_private.prc_versions
            (prc_id, version, name, scenario, instructions, diagnostics, observations)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
          [
            prcId,
            version,
            value.name,
            value.scenario,
            value.instructions,
            JSON.stringify(value.diagnostics),
            JSON.stringify(value.observations),
          ],
        );
        await client.query(
          "UPDATE prc_private.prcs SET current_version = $1, updated_at = now() WHERE id = $2",
          [version, prcId],
        );
      }
      await client.query("COMMIT");
      return send({
        id: prcId,
        name: value.name,
        scenario: value.scenario,
        status: isComplete(value) ? "ready" : "draft",
        version,
        updatedAt: new Date().toISOString(),
        launchCount: 0,
        instructions: value.instructions,
        diagnostics: value.diagnostics,
        observations: value.observations,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const demoSessionMatch = match(/^\/api\/prcs\/([^/]+)\/demo-session$/);
  if (demoSessionMatch && method === "POST")
    fail(410, "La démonstration a été retirée.");

  const launchesForPrc = match(/^\/api\/prcs\/([^/]+)\/launches$/);
  if (launchesForPrc && method === "POST") {
    return send(
      mapLaunch(
        await createLaunch(
          request,
          segment(launchesForPrc[1]),
          await body(request),
        ),
      ),
      201,
    );
  }

  const accessTrialMatch = match(/^\/api\/launches\/([^/]+)\/trial$/);
  if (accessTrialMatch && method === "POST") {
    const teacher = await requireTeacher(request);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const source = (
        await lockManagedLaunch(
          client,
          segment(accessTrialMatch[1]),
          teacher.id,
        )
      ).rows[0];
      if (!source) fail(404, "Activité introuvable.");
      if (source.is_trial) fail(409, "Cette collecte est déjà un essai.");
      const snapshot = { ...source.case_snapshot };
      snapshot.organizerName = teacher.username;
      delete snapshot.teachingSession;
      const trial = (
        await client.query<LaunchRow>(
          `INSERT INTO prc_private.launches(id,prc_id,owner_id,role,name,code,status,case_version,case_snapshot,reference_id,is_trial,reveals)
         VALUES($1,$2,$3,$4,$5,$6,'open',$7,$8::jsonb,$9,true,$10::jsonb) RETURNING *`,
          [
            newId(),
            source.prc_id,
            source.owner_id,
            source.role,
            `${source.name.slice(0, 150)} · Essai`,
            await publicCode(client),
            source.case_version,
            JSON.stringify(snapshot),
            source.reference_id,
            JSON.stringify(
              source.reveals.liveSession
                ? {
                    liveSession: {
                      phase: "answering",
                      openedAt: new Date().toISOString(),
                    },
                  }
                : {},
            ),
          ],
        )
      ).rows[0];
      await client.query("COMMIT");
      const base =
        process.env.APP_BASE_URL?.replace(/\/$/, "") ??
        new URL(request.url).origin;
      return send(
        {
          launchId: trial.id,
          code: trial.code,
          url: `${base}/join/${trial.code}`,
        },
        201,
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const launchMatch = match(/^\/api\/launches\/([^/]+)$/);
  if (launchMatch && method === "GET") {
    const launchId = segment(launchMatch[1]);
    const { launch } = await requireOwner(request, launchId);
    const counts = await launchCounts(launchId);
    const reference = await launchReference(launch);
    return send({
      ...mapLaunch(launch, counts),
      ...(url.searchParams.get("includePanel") === "1" &&
      launch.role === "panel" &&
      launch.status === "open"
        ? { panelPreview: await getPanelSnapshot(launch, 1) }
        : {}),
      reveals: launch.reveals,
      referenceStatus: reference?.status ?? null,
      reference: mapReference(reference, launch.case_snapshot),
      case: launch.case_snapshot,
    });
  }

  const inviteMatch = match(/^\/api\/launches\/([^/]+)\/invitations$/);
  if (inviteMatch && method === "POST") {
    const launchId = segment(inviteMatch[1]);
    const { launch } = await requireOwner(request, launchId);
    if (launch.case_snapshot.teachingSession)
      fail(
        409,
        "Partagez le code ou le lien commun de la séance avec les experts.",
      );
    if (launch.role !== "panel")
      fail(400, "Seul le panel d’experts utilise des invitations.");
    if (launch.status !== "open") fail(409, "Le panel est fermé.");
    const input = await body(request);
    const name = stringValue(input.name, "Nom de l’expert", 160);
    const rawToken = randomBytesBase64();
    const id = newId();
    await pool.query(
      `INSERT INTO prc_private.invitations(id, launch_id, name, token_hash)
       VALUES ($1, $2, $3, $4)`,
      [id, launchId, name, hashToken(rawToken)],
    );
    const base = process.env.APP_BASE_URL?.replace(/\/$/, "") ?? "";
    return send(
      {
        id,
        name,
        url: `${base}/join/${launch.code}?invite=${encodeURIComponent(rawToken)}`,
        code: launch.code,
      },
      201,
    );
  }

  const joinCodeMatch = match(/^\/api\/join\/([^/]+)$/);
  if (joinCodeMatch && method === "GET") {
    const code = normalizeAccessCode(segment(joinCodeMatch[1]));
    const result = await pool.query<LaunchRow>(
      "SELECT * FROM prc_private.launches WHERE code = $1",
      [code],
    );
    if (!result.rows[0]) fail(404, "Code d’activité introuvable.");
    if (result.rows[0].case_snapshot.teachingSession)
      fail(409, "Rejoignez ce cas avec le code commun de sa séance.");
    const principal = await getPrincipal(
      new Request(new URL("/api/participant/response", request.url), {
        headers: request.headers,
      }),
    );
    const own =
      principal?.kind === "participant" &&
      principal.launchId === result.rows[0].id
        ? principal
        : undefined;
    const teacher = (
      await pool.query("SELECT username FROM prc_private.users WHERE id=$1", [
        result.rows[0].owner_id,
      ])
    ).rows[0];
    return send({
      ...caseForJoin(result.rows[0], own),
      teacherName:
        result.rows[0].case_snapshot.organizerName ?? teacher?.username,
      canResume: !!own,
    });
  }

  const joinMatch = match(/^\/api\/launches\/([^/]+)\/join$/);
  if (joinMatch && method === "POST") {
    const launchId = segment(joinMatch[1]);
    const embedded = await pool.query(
      "SELECT case_snapshot->'teachingSession' AS context FROM prc_private.launches WHERE id=$1",
      [launchId],
    );
    if (embedded.rows[0]?.context)
      fail(409, "Utilisez le code commun de la séance pour rejoindre ses cas.");
    const input = await body(request);
    const pseudonym = stringValue(input.pseudonym, "Pseudonyme", 100);
    if (!pseudonym) fail(400, "Saisissez un pseudonyme.");
    let joinKeyHash: string | null = null;
    if (input.joinKey !== undefined) {
      const joinKey = stringValue(input.joinKey, "Jeton de reprise", 100);
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          joinKey,
        )
      ) {
        fail(
          400,
          "Le jeton de reprise doit être un identifiant aléatoire valide.",
        );
      }
      joinKeyHash = hashToken(joinKey);
    }
    const resumed = await getPrincipal(
      new Request(new URL("/api/participant/response", request.url), {
        headers: request.headers,
      }),
    );
    if (resumed?.kind === "participant" && resumed.launchId === launchId) {
      const launchResult = await pool.query<LaunchRow>(
        "SELECT * FROM prc_private.launches WHERE id=$1",
        [launchId],
      );
      const saved = await pool.query(
        "SELECT * FROM prc_private.responses WHERE participant_id=$1",
        [resumed.id],
      );
      if (launchResult.rows[0])
        return send({
          participantId: resumed.id,
          csrfToken: resumed.csrfToken,
          response: mapResponse(saved.rows[0]),
          joinInfo: caseForJoin(launchResult.rows[0]),
        });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const launchResult = await client.query<LaunchRow>(
        "SELECT * FROM prc_private.launches WHERE id = $1 FOR UPDATE",
        [launchId],
      );
      const launch = launchResult.rows[0];
      if (!launch) fail(404, "Activité introuvable.");
      if (joinKeyHash) {
        const existing = await client.query(
          "SELECT id FROM prc_private.participants WHERE launch_id=$1 AND join_key_hash=$2",
          [launchId, joinKeyHash],
        );
        if (existing.rows[0]) {
          const participantId = existing.rows[0].id;
          const saved = await client.query(
            "SELECT * FROM prc_private.responses WHERE participant_id=$1",
            [participantId],
          );
          const session = await createParticipantSession(participantId, client);
          await client.query("COMMIT");
          return send(
            {
              participantId,
              csrfToken: session.csrfToken,
              response: mapResponse(saved.rows[0]),
              joinInfo: caseForJoin(launch),
            },
            200,
            cookieHeaders(session.cookie),
          );
        }
      }
      let invitationId: string | null = null;
      if (launch.role === "panel" && !input.invitationToken) {
        const code = normalizeAccessCode(
          stringValue(input.code, "Code de séance", 100),
        );
        if (!code || code !== launch.code)
          fail(
            403,
            "Saisissez le code de séance ou utilisez votre invitation individuelle.",
          );
      } else if (launch.role === "panel") {
        const invitationToken = stringValue(
          input.invitationToken,
          "Invitation",
          300,
        );
        const invitation = await client.query(
          `SELECT id, used_by FROM prc_private.invitations
            WHERE launch_id = $1 AND token_hash = $2 FOR UPDATE`,
          [launchId, hashToken(invitationToken)],
        );
        if (!invitation.rows[0])
          fail(
            403,
            "Cette invitation individuelle est invalide. Utilisez le lien reçu ou rejoignez la séance avec son code, sans invitation.",
          );
        if (invitation.rows[0].used_by) {
          const participantId = invitation.rows[0].used_by;
          const saved = await client.query(
            "SELECT * FROM prc_private.responses WHERE participant_id=$1",
            [participantId],
          );
          const session = await createParticipantSession(participantId, client);
          await client.query("COMMIT");
          return send(
            {
              participantId,
              csrfToken: session.csrfToken,
              response: mapResponse(saved.rows[0]),
              joinInfo: caseForJoin(launch),
            },
            200,
            cookieHeaders(session.cookie),
          );
        }
        invitationId = invitation.rows[0].id;
      } else if (input.invitationToken) {
        // An expert token cannot be converted into student or teacher privileges.
        fail(400, "L’activité étudiante n’utilise pas d’invitation d’expert.");
      }
      if (launch.status !== "open")
        fail(409, "Cette activité n’accepte plus de réponses.");
      const participantId = newId();
      await client.query(
        `INSERT INTO prc_private.participants(id, launch_id, pseudonym, role, invitation_id, join_key_hash)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          participantId,
          launchId,
          pseudonym,
          launch.role,
          invitationId,
          joinKeyHash,
        ],
      );
      await client.query(
        `INSERT INTO prc_private.responses(participant_id, launch_id, state)
         VALUES ($1, $2, 'draft')`,
        [participantId, launchId],
      );
      if (invitationId) {
        await client.query(
          "UPDATE prc_private.invitations SET used_by = $1 WHERE id = $2",
          [participantId, invitationId],
        );
      }
      const session = await createParticipantSession(participantId, client);
      await client.query("COMMIT");
      return send(
        {
          participantId,
          csrfToken: session.csrfToken,
          response: defaultResponse(),
          joinInfo: caseForJoin(launch),
        },
        200,
        cookieHeaders(session.cookie),
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (path === "/api/participant/pulse" && method === "GET") {
    const participant = await requireParticipant(request);
    if (!participant.teachingMemberId) fail(404, "Séance introuvable.");
    const result = await pool.query(
      `SELECT l.id AS "launchId", s.status,
              md5(jsonb_build_array(l.status, l.reveals, r.revision,
                CASE WHEN l.reveals->'liveSession'->>'phase' IN ('lobby','case')
                     THEN (SELECT count(*) FROM prc_private.participants WHERE launch_id=l.id)
                END)::text) AS signature
       FROM prc_private.teaching_members m
       JOIN prc_private.teaching_sessions s ON s.id=m.session_id
       JOIN prc_private.teaching_session_cases c ON c.session_id=s.id AND c.position=s.current_position
       JOIN prc_private.launches l ON l.id=c.launch_id
       JOIN prc_private.participants p ON p.launch_id=l.id AND p.teaching_member_id=m.id
       JOIN prc_private.responses r ON r.participant_id=p.id
       WHERE m.id=$1`,
      [participant.teachingMemberId],
    );
    if (!result.rows[0]) fail(404, "Cas introuvable.");
    return send(result.rows[0]);
  }

  if (path === "/api/participant/state" && method === "GET") {
    const participant = await requireParticipant(request);
    const result = await pool.query(
      `SELECT l.*,l.case_snapshot->'studentWorkflow' AS workflow,r.state,r.revision,r.updated_at FROM prc_private.launches l JOIN prc_private.responses r ON r.launch_id=l.id WHERE l.id=$1 AND r.participant_id=$2`,
      [participant.launchId, participant.id],
    );
    const row = result.rows[0];
    if (!row) fail(404, "Activité introuvable.");
    return send({
      status: row.status,
      role: row.role,
      reveals: row.reveals,
      published:
        row.role === "students" &&
        (row.status === "published" ||
          (row.workflow?.deliveryMode === "asynchronous" &&
            row.state === "submitted")),
      guidedReview: !!row.workflow,
      deliveryMode:
        row.workflow?.deliveryMode ??
        row.case_snapshot.sessionMode ??
        "synchronous",
      responseState: row.state,
      revision: Number(row.revision),
      updatedAt: row.updated_at,
      liveSession: row.reveals.liveSession,
      serverNow: new Date().toISOString(),
      ...(row.reveals.liveSession
        ? {
            participantCount: (await launchCounts(participant.launchId))
              .participants,
            joinInfo: caseForJoin(row as LaunchRow, participant),
          }
        : {}),
    });
  }

  if (path === "/api/participant/response" && method === "GET") {
    const { participant, launch } = await participantContext(request);
    const result = await pool.query(
      "SELECT * FROM prc_private.responses WHERE participant_id = $1",
      [participant.id],
    );
    return send({
      response: mapResponse(result.rows[0]),
      joinInfo: caseForJoin(launch, participant),
      csrfToken: participant.csrfToken,
    });
  }

  if (path === "/api/participant/response" && method === "PUT") {
    const { participant, launch } = await participantContext(request);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockTeachingParticipant(client, participant);
      const lockedLaunch = await client.query<LaunchRow>(
        "SELECT * FROM prc_private.launches WHERE id = $1 FOR UPDATE",
        [launch.id],
      );
      if (lockedLaunch.rows[0]?.status !== "open")
        fail(409, "Les réponses sont fermées.");
      const liveSession = lockedLaunch.rows[0].reveals.liveSession;
      if (liveSession && liveSession.phase !== "answering")
        fail(409, "Le professeur n’a pas encore ouvert les réponses.");
      const currentResult = await client.query(
        "SELECT * FROM prc_private.responses WHERE participant_id = $1 FOR UPDATE",
        [participant.id],
      );
      const current = currentResult.rows[0];
      if (!current || current.state !== "draft")
        fail(409, "Cette copie est déjà soumise.");
      const input = await body(request);
      if (participant.teachingSessionId && input.launchId !== launch.id)
        fail(
          409,
          "Le cas actif a changé. Actualisez votre copie avant de continuer.",
        );
      const response = validateParticipantResponse(
        input,
        participant,
        launch,
        current,
      );
      const sameChoices = (left: Choice[], right: Choice[]) =>
        left.length === right.length &&
        left.every((choice) =>
          right.some(
            (other) =>
              choice.observationId === other.observationId &&
              choice.sign === other.sign &&
              choice.points === other.points,
          ),
        );
      const identical =
        response.mainDiagnosticId === current.main_diagnostic_id &&
        response.alternativeDiagnosticId ===
          current.alternative_diagnostic_id &&
        sameChoices(response.mainChoices, current.main_choices) &&
        sameChoices(response.alternativeChoices, current.alternative_choices);
      if (identical) {
        await client.query("COMMIT");
        return send({
          response: mapResponse(current),
          joinInfo: caseForJoin(launch),
          csrfToken: participant.csrfToken,
        });
      }
      const suppliedRevision =
        input.revision ??
        input.expectedRevision ??
        (Number(current.revision) === 0 ? 0 : undefined);
      if (
        !Number.isInteger(suppliedRevision) ||
        suppliedRevision !== Number(current.revision)
      ) {
        fail(
          409,
          "Votre copie a changé dans une autre fenêtre. Rechargez la version enregistrée avant de réessayer.",
        );
      }
      const result = await client.query(
        `UPDATE prc_private.responses
            SET main_diagnostic_id = $1, alternative_diagnostic_id = $2,
                main_choices = $3::jsonb, alternative_choices = $4::jsonb, updated_at = clock_timestamp(), revision = revision + 1
          WHERE participant_id = $5 AND state = 'draft'
          RETURNING *`,
        [
          response.mainDiagnosticId,
          response.alternativeDiagnosticId,
          JSON.stringify(response.mainChoices),
          JSON.stringify(response.alternativeChoices),
          participant.id,
        ],
      );
      if (!result.rows[0]) fail(409, "Cette copie est déjà soumise.");
      await client.query("COMMIT");
      return send({
        response: mapResponse(result.rows[0]),
        joinInfo: caseForJoin(launch),
        csrfToken: participant.csrfToken,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (path === "/api/participant/submit" && method === "POST") {
    const { participant, launch } = await participantContext(request);
    const submissionInput = request.body ? await body(request) : {};
    if (
      participant.teachingSessionId &&
      submissionInput.launchId !== launch.id
    ) {
      // An acknowledgement can be lost immediately before the teacher advances.
      // Only the member's own immutable copy can satisfy a revision-bound retry.
      if (
        typeof submissionInput.launchId === "string" &&
        Number.isSafeInteger(submissionInput.expectedRevision)
      ) {
        const old = await pool.query(
          `SELECT r.* FROM prc_private.responses r
           JOIN prc_private.participants p ON p.id=r.participant_id
           WHERE p.teaching_member_id=$1 AND p.launch_id::text=$2
           AND r.state='submitted' AND r.revision=$3::bigint+1`,
          [
            participant.teachingMemberId,
            submissionInput.launchId,
            submissionInput.expectedRevision,
          ],
        );
        if (old.rows[0])
          return send({
            ...mapResponse(old.rows[0]),
            launchId: old.rows[0].launch_id,
            submittedAt: old.rows[0].submitted_at,
          });
      }
      fail(409, "Le cas actif a changé. Actualisez avant de transmettre.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockTeachingParticipant(client, participant);
      const lockedLaunch = await client.query<LaunchRow>(
        "SELECT * FROM prc_private.launches WHERE id = $1 FOR UPDATE",
        [launch.id],
      );
      const responseResult = await client.query(
        `SELECT * FROM prc_private.responses
          WHERE participant_id = $1 FOR UPDATE`,
        [participant.id],
      );
      const response = responseResult.rows[0];
      if (!response) fail(404, "Copie introuvable.");
      if (response.state === "submitted") {
        if (
          submissionInput.expectedRevision !== undefined &&
          submissionInput.expectedRevision !== Number(response.revision) - 1
        )
          fail(409, "La révision confirmée ne correspond pas à votre demande.");
        await client.query("COMMIT");
        return send({
          ...mapResponse(response),
          launchId: launch.id,
          submittedAt: response.submitted_at,
        });
      }
      if (lockedLaunch.rows[0]?.status !== "open")
        fail(409, "Les réponses sont fermées.");
      const liveSession = lockedLaunch.rows[0].reveals.liveSession;
      if (liveSession && liveSession.phase !== "answering")
        fail(409, "Le professeur n’a pas encore ouvert les réponses.");
      if (
        submissionInput.expectedRevision !== undefined &&
        (!Number.isInteger(submissionInput.expectedRevision) ||
          submissionInput.expectedRevision !== Number(response.revision))
      ) {
        fail(
          409,
          "Votre copie a changé dans une autre fenêtre. Rechargez la version enregistrée avant de confirmer la soumission.",
        );
      }
      if (!response.main_diagnostic_id || !response.alternative_diagnostic_id) {
        fail(
          400,
          "Choisissez une impression clinique principale et une impression clinique alternative.",
        );
      }
      if (response.main_diagnostic_id === response.alternative_diagnostic_id) {
        fail(400, "Les deux impressions cliniques doivent être différentes.");
      }
      if (
        response.main_choices.length < 1 ||
        response.alternative_choices.length < 1
      ) {
        fail(
          400,
          "Sélectionnez au moins une observation pour chaque impression clinique.",
        );
      }
      if (
        participant.role === "panel" &&
        (response.main_choices.length !== 5 ||
          response.alternative_choices.length !== 5)
      ) {
        fail(
          400,
          "Le panel doit choisir exactement cinq observations par impression clinique.",
        );
      }
      let score: number | null = null;
      if (
        participant.role === "students" &&
        launch.case_snapshot.studentWorkflow?.requiredChoices === 5 &&
        (response.main_choices.length !== 5 ||
          response.alternative_choices.length !== 5)
      )
        fail(
          400,
          "Choisissez exactement cinq données cliniques pour chacune des deux impressions cliniques.",
        );
      if (
        participant.role === "panel" &&
        [...response.main_choices, ...response.alternative_choices].some(
          (choice: Choice) =>
            !Number.isInteger(choice.points) ||
            Number(choice.points) < 1 ||
            Number(choice.points) > 3,
        )
      )
        fail(
          400,
          "Attribuez de 1 à 3 points à chacune des cinq données choisies pour chaque impression clinique.",
        );
      let components: JsonRecord | null = null;
      if (participant.role === "students") {
        if (!launch.reference_id)
          fail(409, "Le corrigé validé de cette activité est introuvable.");
        const reference = await client.query(
          "SELECT snapshot FROM prc_private.references WHERE id = $1 AND status = 'validated'",
          [launch.reference_id],
        );
        if (!reference.rows[0])
          fail(409, "Le corrigé de référence n’est pas validé.");
        const panelSnapshot = reference.rows[0].snapshot as PanelSnapshot;
        const responseInput = {
          mainDiagnosticId: response.main_diagnostic_id,
          alternativeDiagnosticId: response.alternative_diagnostic_id,
          mainChoices: response.main_choices,
          alternativeChoices: response.alternative_choices,
          panel: panelSnapshot.distributions,
          combineRoles: !!launch.case_snapshot.studentWorkflow,
          scoringVersion: launch.case_snapshot.studentWorkflow?.scoringVersion,
        };
        const frozenRubric = launch.case_snapshot.studentWorkflow?.rubric;
        const graded = frozenRubric
          ? scoreCustomSubmission(frozenRubric, responseInput)
          : scoreSubmission(responseInput);
        score = graded.total;
        components = graded as unknown as JsonRecord;
      }
      const updated = await client.query(
        `UPDATE prc_private.responses
            SET state = 'submitted', submitted_at = clock_timestamp(), updated_at = clock_timestamp(), revision = revision + 1,
                score = $1, score_components = $2::jsonb
          WHERE participant_id = $3 AND state = 'draft'
          RETURNING *`,
        [score, components ? JSON.stringify(components) : null, participant.id],
      );
      if (!updated.rows[0]) fail(409, "Cette copie a déjà été soumise.");
      await client.query("COMMIT");
      return send({
        ...mapResponse(updated.rows[0]),
        launchId: launch.id,
        submittedAt: new Date(updated.rows[0].submitted_at).toISOString(),
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const sessionMatch = match(/^\/api\/launches\/([^/]+)\/session$/);
  if (sessionMatch && method === "POST") {
    const teacher = await requireTeacher(request);
    const input = await body(request);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await lockManagedLaunch(
        client,
        segment(sessionMatch[1]),
        teacher.id,
      );
      const launch = result.rows[0];
      if (!launch || !launch.reveals.liveSession)
        fail(
          400,
          "Cette activité ne possède pas de salle d’attente synchrone.",
        );
      await assertTeachingCurrent(launch, client);
      if (launch.status !== "open") fail(409, "Cette séance est terminée.");
      const session = launch.reveals.liveSession;
      if (input.action === "present") {
        if (session.phase === "answering")
          fail(409, "Les réponses sont déjà ouvertes. Le cas reste projeté.");
        session.phase = "case";
      } else if (input.action === "open") {
        if (session.phase === "lobby")
          fail(409, "Présentez le cas avant d’ouvrir les réponses.");
        // Repeated clicks and retries never restart the clock.
        if (session.phase !== "answering") {
          const duration = input.durationMinutes;
          if (
            duration != null &&
            (!Number.isInteger(duration) ||
              Number(duration) < 1 ||
              Number(duration) > 180)
          )
            fail(
              400,
              "Choisissez une durée entière entre 1 et 180 minutes, ou laissez le champ vide.",
            );
          const now = Date.now();
          session.phase = "answering";
          session.openedAt = new Date(now).toISOString();
          session.endsAt =
            duration == null
              ? null
              : new Date(now + Number(duration) * 60000).toISOString();
        }
      } else fail(400, "Choisissez une étape de séance valide.");
      const updated = await client.query<LaunchRow>(
        "UPDATE prc_private.launches SET reveals=jsonb_set(reveals,'{liveSession}',$1::jsonb) WHERE id=$2 RETURNING *",
        [JSON.stringify(session), launch.id],
      );
      await client.query("COMMIT");
      return send(
        mapLaunch(updated.rows[0], await launchCounts(launch.id, client)),
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const closeMatch = match(/^\/api\/launches\/([^/]+)\/close$/);
  if (closeMatch && method === "POST") {
    const launchId = segment(closeMatch[1]);
    const { teacher } = await requireOwner(request, launchId);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await lockManagedLaunch(client, launchId, teacher.id);
      const launch = locked.rows[0];
      if (!launch) fail(404, "Activité introuvable.");
      await assertTeachingCurrent(launch, client);
      if (launch.status !== "open") {
        await client.query("COMMIT");
        return send(mapLaunch(launch, await launchCounts(launchId, client)));
      }
      const aggregate = await getPanelSnapshot(launch, 1, client);
      const updated = await client.query<LaunchRow>(
        "UPDATE prc_private.launches SET status='closed',closed_at=clock_timestamp(),aggregate_snapshot=$1::jsonb WHERE id=$2 RETURNING *",
        [JSON.stringify(aggregate), launchId],
      );
      await client.query("COMMIT");
      return send(
        mapLaunch(updated.rows[0], await launchCounts(launchId, client)),
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const discussionMatch = match(/^\/api\/launches\/([^/]+)\/discussion$/);
  if (discussionMatch && method === "POST") {
    const teacher = await requireTeacher(request);
    const input = await body(request);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await lockManagedLaunch(
        client,
        segment(discussionMatch[1]),
        teacher.id,
      );
      const launch = result.rows[0];
      if (!launch) fail(404, "Activité introuvable.");
      await assertTeachingCurrent(launch, client);
      if (launch.case_snapshot.studentWorkflow?.deliveryMode !== "synchronous")
        fail(400, "Cette action concerne une séance étudiante synchrone.");
      if (launch.status === "open")
        fail(409, "Terminez le temps de réponse avant la discussion.");
      const reveals = { ...launch.reveals };
      if (input.action === "comparison") reveals.diagnosticComparison = true;
      else if (input.action === "diagnostic") {
        const id = stringValue(input.diagnosticId, "Impression clinique", 100);
        if (!launch.case_snapshot.diagnostics.some((row) => row.id === id))
          fail(400, "Cette impression clinique ne fait pas partie du cas.");
        if (!reveals.diagnosticComparison)
          fail(
            409,
            "Affichez d’abord la comparaison des impressions cliniques.",
          );
        const reference = await client.query<{ snapshot: PanelSnapshot }>(
          "SELECT snapshot FROM prc_private.references WHERE id=$1",
          [launch.reference_id],
        );
        if (
          !reference.rows[0]?.snapshot.distributions.some(
            (row) => row.diagnosticId === id && row.expertCount > 0,
          )
        )
          fail(
            400,
            "Cette impression clinique n’a pas été retenue par les experts et ne possède pas de corrigé à présenter.",
          );
        reveals.correctedDiagnosticIds = [
          ...new Set([...(reveals.correctedDiagnosticIds ?? []), id]),
        ];
        reveals.activeDiagnosticId = id;
      } else fail(400, "Choisissez une étape de discussion valide.");
      const updated = await client.query<LaunchRow>(
        "UPDATE prc_private.launches SET reveals=$1::jsonb,status=CASE WHEN status='closed' THEN 'revealed' ELSE status END WHERE id=$2 RETURNING *",
        [JSON.stringify(reveals), launch.id],
      );
      await client.query("COMMIT");
      return send(
        mapLaunch(updated.rows[0], await launchCounts(launch.id, client)),
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const revealMatch = match(/^\/api\/launches\/([^/]+)\/reveal$/);
  if (revealMatch && method === "POST") {
    const launchId = segment(revealMatch[1]);
    const { launch } = await requireOwner(request, launchId);
    if (launch.status === "open")
      fail(409, "Fermez la collecte avant de révéler les résultats.");
    const input = await body(request);
    const allowedKeys = [
      "mainDiagnostic",
      "mainArguments",
      "alternativeDiagnostic",
      "alternativeArguments",
      "reference",
      "mainDiagnosticTopOnly",
    ] as const;
    const reveals: Partial<RevealState> = {};
    for (const key of allowedKeys) {
      if (typeof input[key] === "boolean") reveals[key] = input[key] as boolean;
    }
    const result = await pool.query<LaunchRow>(
      `UPDATE prc_private.launches SET reveals = reveals || $1::jsonb,
          status = CASE WHEN status = 'closed' THEN 'revealed' ELSE status END
        WHERE id = $2 RETURNING *`,
      [JSON.stringify(reveals), launchId],
    );
    return send(mapLaunch(result.rows[0], await launchCounts(launchId)));
  }

  const panelMatch = match(/^\/api\/launches\/([^/]+)\/panel-results$/);
  if (panelMatch && method === "GET") {
    const launchId = segment(panelMatch[1]);
    const launchResult = await pool.query<LaunchRow>(
      "SELECT * FROM prc_private.launches WHERE id = $1 AND role = 'panel'",
      [launchId],
    );
    const launch = launchResult.rows[0];
    if (!launch) fail(404, "Panel introuvable.");
    const principal = await getPrincipal(request);
    if (!principal) fail(401, "Connexion requise.");
    if (principal.kind === "teacher") {
      if (principal.mustChangePassword)
        fail(403, "Le mot de passe initial doit être changé.");
      const access = await pool.query(
        "SELECT prc_private.can_manage_launch($1,$2) AS allowed",
        [launch.id, principal.id],
      );
      if (!access.rows[0].allowed) fail(404, "Panel introuvable.");
    } else if (principal.launchId !== launch.id || principal.role !== "panel") {
      fail(403, "Le professeur n’a pas encore révélé les résultats du panel.");
    }
    if (launch.status === "open" && principal.kind !== "teacher")
      fail(409, "Les résultats du panel restent masqués pendant la collecte.");
    if (principal.kind === "participant" && !launch.reveals.reference)
      fail(403, "Le professeur n’a pas encore révélé les résultats du panel.");
    const panel = await getPanelSnapshot(launch, 1);
    return send(panel);
  }

  const generateMatch = match(
    /^\/api\/launches\/([^/]+)\/reference\/generate$/,
  );
  if (generateMatch && method === "POST") {
    const launchId = segment(generateMatch[1]);
    const { teacher } = await requireOwner(request, launchId);
    const input = await body(request);
    const minimum = Number(input.minimumPanelSize);
    if (!Number.isInteger(minimum) || minimum < 1 || minimum > 100)
      fail(400, "Le minimum de réponses expertes doit être entre 1 et 100.");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await lockManagedLaunch(client, launchId, teacher.id);
      const launch = found.rows[0];
      if (!launch) fail(404, "Activité introuvable.");
      if (launch.role !== "panel")
        fail(400, "Le corrigé se génère à partir d’un lancement panel.");
      if (launch.is_trial)
        fail(
          409,
          "Les réponses d’essai sont isolées et ne peuvent pas établir un corrigé réel.",
        );
      if (launch.status === "open")
        fail(409, "Fermez le panel avant de générer le corrigé.");
      const current = await client.query(
        "SELECT * FROM prc_private.references WHERE launch_id=$1 FOR UPDATE",
        [launchId],
      );
      if (current.rows[0]?.status === "validated")
        fail(409, "Le corrigé est déjà validé et ne peut plus être modifié.");
      const panel = await getPanelSnapshot(launch, minimum, client);
      if (panel.totalSubmissions < minimum)
        fail(
          409,
          `Le panel compte ${panel.totalSubmissions} réponse(s) définitive(s), mais le minimum demandé est ${minimum}.`,
        );
      const sources = await client.query(
        "SELECT participant_id FROM prc_private.responses WHERE launch_id=$1 AND state='submitted' ORDER BY submitted_at",
        [launchId],
      );
      const snapshot = {
        ...panel,
        caseVersion: launch.case_version,
        case: launch.case_snapshot,
        rubric:
          current.rows[0]?.snapshot?.rubric ??
          defaultRubric(launch.case_snapshot, panel.distributions),
        scoring: {
          version: "V2",
          mainDiagnosis: 2,
          mainJustification: 8,
          alternativeDiagnosis: 2,
          alternativeJustification: 8,
          total: 20,
          description:
            "Diagnostic représenté dans le même rôle = 2 points ; justification = 8 × R/C. R additionne les points experts concordant avec les signes retenus ; C additionne les cinq plus grands totaux directionnels. Les anciennes réponses sans pondération comptent pour un point par donnée. L’étudiant n’attribue aucun point.",
        },
      };
      const result = await client.query(
        `INSERT INTO prc_private.references(id,launch_id,status,minimum_panel_size,panel_size,source_submission_ids,snapshot)
         VALUES($1,$2,'draft',$3,$4,$5,$6::jsonb)
         ON CONFLICT(launch_id) DO UPDATE SET minimum_panel_size=EXCLUDED.minimum_panel_size,panel_size=EXCLUDED.panel_size,source_submission_ids=EXCLUDED.source_submission_ids,snapshot=EXCLUDED.snapshot,explanation='',created_at=clock_timestamp()
         WHERE prc_private.references.status='draft' RETURNING *`,
        [
          newId(),
          launchId,
          minimum,
          panel.totalSubmissions,
          sources.rows.map((row) => row.participant_id),
          JSON.stringify(snapshot),
        ],
      );
      await client.query(
        "UPDATE prc_private.launches SET aggregate_snapshot=COALESCE(aggregate_snapshot,$1::jsonb) WHERE id=$2",
        [JSON.stringify(panel), launchId],
      );
      await client.query("COMMIT");
      return send(mapReference(result.rows[0], launch.case_snapshot));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const rubricMatch = match(/^\/api\/launches\/([^/]+)\/reference\/rubric$/);
  if (rubricMatch && method === "PUT") {
    const teacher = await requireTeacher(request);
    const input = await body(request);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await lockManagedLaunch(
        client,
        segment(rubricMatch[1]),
        teacher.id,
      );
      const launch = found.rows[0];
      if (
        !launch ||
        launch.role !== "panel" ||
        launch.status === "open" ||
        launch.is_trial
      )
        fail(
          409,
          "Générez le corrigé d’un panel fermé avant de personnaliser le barème.",
        );
      const result = await client.query(
        "SELECT * FROM prc_private.references WHERE launch_id=$1 FOR UPDATE",
        [launch.id],
      );
      const reference = result.rows[0];
      if (!reference) fail(409, "Générez d’abord le corrigé du panel.");
      const current =
        reference.snapshot.rubric ??
        defaultRubric(launch.case_snapshot, reference.snapshot.distributions);
      if (input.revision !== current.revision)
        fail(
          409,
          "Ce barème a été modifié ailleurs. Rechargez-le avant d’enregistrer.",
        );
      let rubric: Rubric;
      try {
        rubric = parseRubric(
          input.rubric,
          launch.case_snapshot,
          current.revision + 1,
        );
      } catch (error) {
        fail(400, (error as Error).message);
      }
      const updated = await client.query(
        "UPDATE prc_private.references SET snapshot=jsonb_set(snapshot,'{rubric}',$1::jsonb) WHERE id=$2 RETURNING *",
        [JSON.stringify(rubric), reference.id],
      );
      await client.query(
        "UPDATE prc_private.prcs SET updated_at=clock_timestamp() WHERE id=$1",
        [launch.prc_id],
      );
      await client.query("COMMIT");
      return send(mapReference(updated.rows[0], launch.case_snapshot));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const validateMatch = match(
    /^\/api\/launches\/([^/]+)\/reference\/validate$/,
  );
  if (validateMatch && method === "POST") {
    const launchId = segment(validateMatch[1]);
    const { teacher } = await requireOwner(request, launchId);
    const input = await body(request);
    const explanation = optionalString(input.explanation, 5000);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await lockManagedLaunch(client, launchId, teacher.id);
      const launch = locked.rows[0];
      if (!launch) fail(404, "Activité introuvable.");
      if (launch.is_trial)
        fail(
          409,
          "Une activité d’essai ne peut pas établir une référence réelle.",
        );
      const referenceResult = await client.query(
        "SELECT * FROM prc_private.references WHERE launch_id=$1 FOR UPDATE",
        [launchId],
      );
      const reference = referenceResult.rows[0];
      if (!reference) fail(409, "Générez d’abord le corrigé du panel.");
      if (reference.status === "validated") {
        await client.query("COMMIT");
        return send(mapReference(reference, launch.case_snapshot));
      }
      const snapshot = reference.snapshot as PanelSnapshot;
      if (
        snapshot.distributions.some(
          (row) => row.expertCount > 0 && row.ceiling === 0,
        )
      )
        fail(
          409,
          "Validation bloquée : une impression clinique représentée n’a aucune donnée cotable (C = 0).",
        );
      const updated = await client.query(
        "UPDATE prc_private.references SET status='validated',explanation=$1,validated_at=clock_timestamp() WHERE id=$2 RETURNING *",
        [explanation, reference.id],
      );
      await client.query(
        "UPDATE prc_private.launches SET reference_id=$1 WHERE id=$2",
        [reference.id, launchId],
      );
      await client.query("COMMIT");
      return send(mapReference(updated.rows[0], launch.case_snapshot));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const publishMatch = match(/^\/api\/launches\/([^/]+)\/publish$/);
  if (publishMatch && method === "POST") {
    const launchId = segment(publishMatch[1]);
    const { launch } = await requireOwner(request, launchId);
    if (launch.role !== "students")
      fail(400, "Seuls les résultats étudiants peuvent être publiés.");
    if (launch.status === "open")
      fail(409, "Fermez l’activité avant de publier les résultats.");
    const reference = launch.reference_id
      ? await pool.query(
          "SELECT status FROM prc_private.references WHERE id = $1",
          [launch.reference_id],
        )
      : { rows: [] };
    if (reference.rows[0]?.status !== "validated")
      fail(409, "Un corrigé validé est requis.");
    const counts = await launchCounts(launchId);
    if (!counts.submissions) fail(409, "Aucune copie définitive à publier.");
    const result = await pool.query<LaunchRow>(
      `UPDATE prc_private.launches SET status = 'published', published_at = COALESCE(published_at,clock_timestamp())
        WHERE id = $1 RETURNING *`,
      [launchId],
    );
    return send(mapLaunch(result.rows[0], counts));
  }

  const choicesMatch = match(/^\/api\/launches\/([^/]+)\/choice-analysis$/);
  if (choicesMatch && method === "GET") {
    const { launch } = await requireOwner(request, segment(choicesMatch[1]));
    if (launch.role !== "students")
      fail(400, "Ce bilan concerne uniquement les groupes étudiants.");
    const responses = await pool.query<ChoiceResponse>(
      `SELECT r.state,r.main_diagnostic_id,r.alternative_diagnostic_id,r.main_choices,r.alternative_choices
       FROM prc_private.participants p JOIN prc_private.responses r ON r.participant_id=p.id
       WHERE p.launch_id=$1 AND p.role='students' AND r.state='submitted' ORDER BY p.id`,
      [launch.id],
    );
    const reference = await launchReference(launch);
    return send({
      ...studentChoiceAnalysis(
        launch.case_snapshot,
        responses.rows,
        reference?.snapshot as PanelSnapshot | undefined,
      ),
      status: launch.status,
    });
  }

  const resultsMatch = match(/^\/api\/launches\/([^/]+)\/results$/);
  if (resultsMatch && method === "GET") {
    const launchId = segment(resultsMatch[1]);
    await requireOwner(request, launchId);
    const launchResult = await pool.query<LaunchRow>(
      "SELECT * FROM prc_private.launches WHERE id = $1",
      [launchId],
    );
    const launch = launchResult.rows[0];
    const participants = await pool.query(
      `SELECT p.id, p.pseudonym, p.role, p.created_at, r.state, r.submitted_at,
              r.score, r.score_components
         FROM prc_private.participants p
         LEFT JOIN prc_private.responses r ON r.participant_id = p.id
        WHERE p.launch_id = $1 ORDER BY p.created_at`,
      [launchId],
    );
    const counts = await launchCounts(launchId);
    return send({
      launch: mapLaunch(launch, counts),
      participants: participants.rows.map((row) => ({
        id: row.id,
        pseudonym: row.pseudonym,
        role: row.role,
        state: row.state ?? "draft",
        submittedAt: row.submitted_at,
        score: row.score == null ? null : Number(row.score),
        components: row.score_components,
      })),
      submittedCount: counts.submissions,
      participantCount: counts.participants,
      case: launch.case_snapshot,
      reveals: launch.reveals,
      discussion: await studentDiscussion(launch, undefined, true),
      gradeDistribution: await launchGradeDistribution(launch, true),
      class:
        launch.status !== "open" && launch.role === "students"
          ? await getPanelSnapshot(launch, 1)
          : {},
      panel:
        launch.status !== "open"
          ? launch.role === "panel"
            ? await getPanelSnapshot(launch, 1)
            : ((await launchReference(launch))?.snapshot ?? {})
          : {},
    });
  }

  const projectionMatch = match(/^\/api\/launches\/([^/]+)\/projection$/);
  if (projectionMatch && method === "GET") {
    const { launch } = await requireOwner(request, segment(projectionMatch[1]));
    return send({
      launch: {
        ...mapLaunch(launch, await launchCounts(launch.id)),
        reveals: launch.reveals,
      },
      case: launch.case_snapshot,
      role: launch.role,
      status: launch.status,
      reveals: launch.reveals,
      ...(await visibleAggregates(launch)),
      discussion: await studentDiscussion(launch),
      gradeDistribution: await launchGradeDistribution(launch),
    });
  }

  if (path === "/api/participant/reveal-ticket" && method === "GET") {
    const { participant, launch } = await participantContext(request);
    if (
      launch.id !== url.searchParams.get("launch") ||
      participant.role !== "students" ||
      launch.case_snapshot.studentWorkflow?.deliveryMode !== "synchronous"
    )
      fail(403, "Ce signal appartient à une autre activité.");
    return send({ ticket: revealTicket(launch.id) });
  }

  if (path === "/api/participant/results" && method === "GET") {
    const { participant, launch } = await participantContext(request);
    const result = await pool.query(
      "SELECT * FROM prc_private.responses WHERE participant_id=$1",
      [participant.id],
    );
    const responseRow = result.rows[0];
    return send(await participantResultsData(launch, result.rows[0]));
  }

  fail(404, "Cette route n’existe pas.");
}

async function publicCode(
  client: PoolClient,
  session = false,
  requested?: unknown,
): Promise<string> {
  const custom =
    requested == null || requested === ""
      ? ""
      : stringValue(requested, "Code de séance", 6).toUpperCase();
  if (custom && !/^[A-Z0-9]{3,6}$/.test(custom))
    fail(400, "Le code doit contenir de 3 à 6 lettres ou chiffres.");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 12; attempt++) {
    const bytes = randomBytes(6);
    const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join(
      "",
    );
    const candidate = custom || (session ? "S" + code.slice(1) : code);
    if (!session && candidate.startsWith("S")) continue;
    await client.query("SELECT pg_advisory_xact_lock(14710, hashtext($1))", [
      candidate,
    ]);
    const existing = await client.query(
      "SELECT 1 FROM prc_private.teaching_sessions WHERE code=$1 UNION ALL SELECT 1 FROM prc_private.launches WHERE code=$1",
      [candidate],
    );
    if (!existing.rowCount) return candidate;
    if (custom)
      fail(409, "Ce code est déjà utilisé. Choisissez un autre code.");
  }
  return fail(503, "Réessayez la création du code de séance.");
}

function randomBytesBase64(): string {
  return randomBytes(24).toString("base64url");
}

async function submittedIds(launchId: string): Promise<string[]> {
  const result = await pool.query(
    `SELECT participant_id FROM prc_private.responses
      WHERE launch_id = $1 AND state = 'submitted'
      ORDER BY submitted_at`,
    [launchId],
  );
  return result.rows.map((row) => row.participant_id as string);
}

export async function handleApiRequest(request: Request): Promise<Response> {
  try {
    const deploymentError = deploymentDatabaseError();
    if (deploymentError) return send({ error: deploymentError }, 503);
    const url = new URL(request.url);
    const path = url.pathname.startsWith("/api/")
      ? url.pathname
      : `/api${url.pathname === "/" ? "" : url.pathname}`;
    const normalized = new Request(
      new URL(`${path}${url.search}`, url.origin),
      request,
    );
    return await handle(normalized);
  } catch (error) {
    if (error instanceof ApiError || error instanceof AttendanceError)
      return send({ error: error.message }, error.status);
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "UNKNOWN";
    // Log classifications only: SQL errors and connection strings may contain secrets.
    console.error("prc_api_error", {
      code: /^[A-Z0-9_]+$/.test(code) ? code : "UNKNOWN",
    });
    const connectionErrors: Record<string, string> = {
      SELF_SIGNED_CERT_IN_CHAIN:
        "La connexion sécurisée à Supabase nécessite son certificat d’autorité. Configurez DATABASE_SSL_ROOT_CERT côté serveur.",
      UNABLE_TO_VERIFY_LEAF_SIGNATURE:
        "Le certificat Supabase n’est pas reconnu. Configurez son certificat d’autorité côté serveur.",
      CERT_HAS_EXPIRED:
        "Le certificat de connexion à la base a expiré. Vérifiez sa configuration.",
      ENOTFOUND:
        "Le serveur de base de données est introuvable. Vérifiez l’adresse DATABASE_URL dans Netlify.",
      EAI_AGAIN:
        "Le serveur de base de données est temporairement inaccessible. Réessayez.",
      "28P01":
        "La connexion à Supabase est refusée. Vérifiez les identifiants de base de données dans Netlify.",
      "42P01":
        "La base de données nécessite les migrations de cette version de l’application.",
      "42703":
        "Les migrations de cette version doivent être appliquées à la base de données.",
      "42883":
        "La base nécessite la migration de collaboration 004_collaboration.sql avant cette version de l’application.",
    };
    if (connectionErrors[code])
      return send({ error: connectionErrors[code] }, 503);
    const message = error instanceof Error ? error.message : "Erreur interne.";
    if (message.includes("duplicate key"))
      return send({ error: "Cette valeur existe déjà." }, 409);
    return send({ error: "Une erreur est survenue. Réessayez." }, 500);
  }
}
