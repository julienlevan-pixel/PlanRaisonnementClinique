import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Eye,
  FlaskConical,
  Plus,
  Save,
  Undo2,
  X,
} from "lucide-react";
import { Link, useLocation, useParams } from "wouter";
import {
  getGetWorkspaceSummaryQueryKey,
  getListPrcsQueryKey,
} from "@workspace/api-client-react";
import type { AppActions } from "../app/actions";
import { api } from "../app/api";
import {
  Area,
  AuthenticatedPage,
  Btn,
  ErrorBox,
  Input,
  Loading,
  SectionTitle,
} from "../app/ui";
import { dateLabel, getError } from "../app/utils";
import { CasePreview } from "./CasePreview";
import { ProfessorStage } from "./ProfessorJourney";
import { Sharing } from "./Sharing";
import { DemoStudentSessions } from "./DemoStudentSessions";
import "./student-review.css";
import {
  workflowLabel,
  type Observation,
  type PrcDetail,
} from "./library-model";
import "./library-editor.css";

type DraftObservation = Observation & { placeholder?: true };

type FormData = {
  name: string;
  scenario: string;
  instructions: string;
  diagnostics: string[];
  observations: DraftObservation[];
};
type UndoEntry = {
  label: string;
  observations?: DraftObservation[];
  diagnostics?: string[];
};
const makeBlankObservation = (position: number): DraftObservation => ({
  id: crypto.randomUUID(),
  text: "",
  category: "",
  position,
  placeholder: true,
});

const withBlankRows = (observations: Observation[]): DraftObservation[] => [
  ...observations,
  ...Array.from({ length: Math.max(0, 20 - observations.length) }, (_, index) =>
    makeBlankObservation(observations.length + index),
  ),
];

const emptyForm = (): FormData => ({
  name: "",
  scenario: "",
  instructions:
    "Choisissez deux diagnostics distincts. Pour chaque impression clinique, retenez les données discriminantes et indiquez si elles sont en faveur (+) ou en défaveur (−). Panel : cinq données par impression clinique. Étudiants : de une à cinq.",
  diagnostics: ["", "", "", ""],
  observations: withBlankRows([]),
});
const fromDocument = (data: PrcDetail): FormData => ({
  name: data.name,
  scenario: data.scenario,
  instructions: data.instructions,
  diagnostics: data.diagnostics.map((diagnostic) => diagnostic.label),
  observations: withBlankRows(
    [...data.observations].sort((a, b) => a.position - b.position),
  ),
});
const normalizeOrder = (observations: DraftObservation[]) =>
  observations.map((observation, position) => ({ ...observation, position }));

export function PrcEditor({ actions }: { actions: AppActions }) {
  const { prcId = "new" } = useParams<{ prcId: string }>();
  const isNew = prcId === "new";
  const [, navigate] = useLocation();
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: ["editor", prcId],
    queryFn: () => api<PrcDetail>(`/api/prcs/${prcId}`),
    enabled: !isNew,
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      query.state.data?.shared && document.visibilityState === "visible"
        ? 15000
        : false,
    refetchIntervalInBackground: false,
  });
  const [form, setForm] = useState<FormData>(emptyForm);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [history, setHistory] = useState<UndoEntry[]>([]);
  const [preview, setPreview] = useState(false);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const baseVersion = useRef<number | null>(null);
  const [deliveryMode, setDeliveryMode] = useState<
    "synchronous" | "asynchronous"
  >("synchronous");
  const [panelMode, setPanelMode] = useState<"synchronous" | "asynchronous">(
    "synchronous",
  );
  const [trial, setTrial] = useState<{
    invitationUrl: string;
    code: string;
    launch: { id: string };
  } | null>(null);
  const loaded = useRef<string | null>(null);
  const pendingObservationFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingObservationFocus.current) return;
    document
      .getElementById(`editor-observation-${pendingObservationFocus.current}`)
      ?.focus();
    pendingObservationFocus.current = null;
  }, [form.observations]);
  useEffect(() => {
    if (loaded.current === prcId) return;
    if (isNew || query.data) {
      setForm(isNew ? emptyForm() : fromDocument(query.data!));
      baseVersion.current = isNew ? null : query.data!.version;
      setConflict(false);
      setDirty(false);
      setHistory([]);
      setTrial(null);
      setDeliveryMode("synchronous");
      setPanelMode("synchronous");
      setError("");
      setStatus("");
      loaded.current = prcId;
    }
  }, [prcId, isNew, query.data]);
  useEffect(() => {
    if (
      !query.data ||
      dirty ||
      saving ||
      busy ||
      conflict ||
      loaded.current !== prcId ||
      query.data.version === baseVersion.current
    )
      return;
    setForm(fromDocument(query.data));
    baseVersion.current = query.data.version;
    setStatus("Version récente chargée");
  }, [query.data, dirty, saving, busy, conflict, prcId]);
  const canManageSessions =
    isNew || query.data?.permissions?.manageSessions !== false;
  const newerVersion =
    !isNew &&
    !!query.data &&
    baseVersion.current !== null &&
    query.data.version > baseVersion.current;
  const loadLatest = async () => {
    if (
      dirty &&
      !window.confirm(
        "Charger la version récente ? Vos modifications locales non enregistrées seront remplacées.",
      )
    )
      return;
    setBusy(true);
    try {
      const document = await api<PrcDetail>(`/api/prcs/${prcId}`);
      setForm(fromDocument(document));
      baseVersion.current = document.version;
      setDirty(false);
      setConflict(false);
      setHistory([]);
      setError("");
      setStatus("Version récente chargée");
      cache.setQueryData(["editor", prcId], document);
    } catch (cause) {
      setError(getError(cause));
    } finally {
      setBusy(false);
    }
  };
  const update = <K extends keyof FormData>(key: K, value: FormData[K]) => {
    setForm((previous) => ({ ...previous, [key]: value }));
    setDirty(true);
    setStatus("Modifications non enregistrées");
  };
  const remember = (entry: UndoEntry) =>
    setHistory((previous) => [...previous.slice(-19), entry]);
  const addObservation = () => {
    const observation = makeBlankObservation(form.observations.length);
    pendingObservationFocus.current = observation.id;
    update("observations", [...form.observations, observation]);
  };
  const undo = () => {
    const entry = history.at(-1);
    if (!entry) return;
    setHistory((previous) => previous.slice(0, -1));
    if (entry.observations) {
      const current = new Map(
        form.observations.map((observation) => [observation.id, observation]),
      );
      const previousIds = new Set(
        entry.observations.map((observation) => observation.id),
      );
      update(
        "observations",
        normalizeOrder([
          ...entry.observations.map(
            (observation) => current.get(observation.id) || observation,
          ),
          ...form.observations.filter(
            (observation) => !previousIds.has(observation.id),
          ),
        ]),
      );
    }
    if (entry.diagnostics) update("diagnostics", entry.diagnostics);
  };
  const move = (index: number, delta: number) => {
    const observations = [...form.observations];
    remember({
      label: "le déplacement",
      observations: structuredClone(observations),
    });
    [observations[index], observations[index + delta]] = [
      observations[index + delta],
      observations[index],
    ];
    update("observations", normalizeOrder(observations));
  };
  const extended = isNew || query.data?.extendedRequirements;
  const diagnosticCount = new Set(
    form.diagnostics
      .map((label) => label.trim().replace(/\s+/g, " ").toLocaleLowerCase("fr"))
      .filter(Boolean),
  ).size;
  const observationCount = form.observations.filter((row) =>
    row.text.trim(),
  ).length;
  const missing = [
    !form.name.trim() && "prc-name",
    !form.scenario.trim() && "prc-scenario",
    (extended
      ? diagnosticCount
      : new Set(form.diagnostics.map((label) => label.trim()).filter(Boolean))
          .size) < (extended ? 4 : 2) && "prc-diagnostics",
    observationCount < (extended ? 20 : 5) && "prc-observations",
  ].filter((field): field is string => typeof field === "string");
  const focus = (id: string) => {
    const element = document.getElementById(id);
    element?.scrollIntoView({ behavior: "smooth", block: "center" });
    element?.focus();
  };
  const save = async (): Promise<PrcDetail> => {
    setSaving(true);
    setError("");
    setStatus("Enregistrement…");
    try {
      if (conflict)
        throw new Error(
          "Chargez la version récente avant d’enregistrer. Vos modifications locales sont conservées.",
        );
      const result = await api<PrcDetail>(
        isNew ? "/api/prcs" : `/api/prcs/${prcId}`,
        isNew ? "POST" : "PUT",
        {
          ...form,
          ...(!isNew ? { version: baseVersion.current } : {}),
          observations: form.observations
            .filter((row) => !row.placeholder || row.text.trim())
            .map(({ id, text, category }, position) => ({
              id,
              text,
              category,
              position,
            })),
        },
      );
      const document = isNew
        ? result
        : await api<PrcDetail>(`/api/prcs/${result.id}`);
      setForm(fromDocument(document));
      setDirty(false);
      setHistory([]);
      setStatus("Enregistré en base");
      baseVersion.current = document.version;
      loaded.current = result.id;
      cache.setQueryData(["editor", result.id], document);
      cache.invalidateQueries({ queryKey: ["library"] });
      cache.invalidateQueries({ queryKey: getListPrcsQueryKey() });
      cache.invalidateQueries({ queryKey: getGetWorkspaceSummaryQueryKey() });
      if (isNew) navigate(`/prc/${result.id}`);
      return document;
    } catch (cause) {
      if ((cause as { status?: number }).status === 409) {
        setConflict(true);
        void query.refetch();
      }
      setStatus("Enregistrement impossible");
      setError(getError(cause));
      throw cause;
    } finally {
      setSaving(false);
    }
  };
  const submitSave = (event: FormEvent) => {
    event.preventDefault();
    save().catch(() => {});
  };
  const launch = async (role: "panel" | "students" | "trial") => {
    if (!canManageSessions || conflict) return;
    if (missing.length) {
      setError(
        "Complétez les éléments indiqués avant de lancer le questionnaire. Un brouillon incomplet peut être enregistré.",
      );
      focus(missing[0]);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const document = isNew || dirty ? await save() : query.data!;
      if (role === "trial") {
        const result = await api<{
          invitationUrl: string;
          code: string;
          launch: { id: string };
        }>(`/api/prcs/${document.id}/trial`, "POST", {});
        setTrial(result);
        cache.invalidateQueries({ queryKey: ["editor", document.id] });
      } else {
        const result = await api<{ id: string }>(
          `/api/prcs/${document.id}/launches`,
          "POST",
          {
            role,
            sessionMode: role === "students" ? deliveryMode : panelMode,
            ...(role === "students" ? { deliveryMode } : {}),
          },
        );
        navigate(`/activity/${result.id}`);
      }
    } catch (cause) {
      setError(getError(cause));
    } finally {
      setBusy(false);
    }
  };
  const canPreview =
    preview ||
    !!form.scenario.trim() ||
    form.diagnostics.some((label) => label.trim()) ||
    form.observations.some((observation) => observation.text.trim());
  const step = missing.length
    ? "prepare"
    : dirty
      ? "panel"
      : query.data?.workflow?.step || "panel";
  const next = () => {
    if (!dirty && query.data?.workflow?.panelLaunchId && step !== "students") {
      navigate(`/activity/${query.data.workflow.panelLaunchId}`);
      return;
    }
    launch(step === "students" ? "students" : "panel");
  };
  if (!isNew && query.isLoading)
    return (
      <AuthenticatedPage actions={actions}>
        <Loading label="Chargement du PRC…" />
      </AuthenticatedPage>
    );
  if (!isNew && query.isError)
    return (
      <AuthenticatedPage actions={actions}>
        <ErrorBox
          message={getError(query.error)}
          retry={() => query.refetch()}
        />
      </AuthenticatedPage>
    );
  return (
    <AuthenticatedPage actions={actions}>
      <div className="back-heading">
        <Link href="/prcs" className="back-link">
          <ArrowLeft size={15} /> Mes PRC
        </Link>
        <div className="editor-actions">
          {!isNew && (
            <Btn
              kind="outline"
              onClick={() => setSharingOpen((value) => !value)}
            >
              {sharingOpen
                ? "Fermer le partage"
                : query.data?.permissions?.share === false
                  ? "Collaborateurs"
                  : "Partager"}
            </Btn>
          )}
          {canPreview && (
            <Btn kind="outline" onClick={() => setPreview((value) => !value)}>
              <Eye size={15} />{" "}
              {preview ? "Fermer l’aperçu" : "Prévisualiser le questionnaire"}
            </Btn>
          )}
          <Btn
            type="submit"
            form="prc-form"
            disabled={saving || busy || conflict || (!dirty && !isNew)}
          >
            <Save size={15} /> Enregistrer
          </Btn>
        </div>
      </div>
      <SectionTitle
        eyebrow={
          query.data?.isDemo ? "DÉMONSTRATION — DONNÉES FICTIVES" : undefined
        }
        title={isNew ? "Nouveau PRC" : form.name || "PRC sans nom"}
        aside={
          query.data?.archived ? (
            <span className="editor-version">Archivé</span>
          ) : (
            <ProfessorStage step={step} />
          )
        }
      />
      <div className="editor-progress">
        <span className="save-status" role="status">
          {saving
            ? "Enregistrement…"
            : status ||
              (isNew
                ? "Brouillon non enregistré"
                : dirty
                  ? "Modifications non enregistrées"
                  : "")}
        </span>
        {history.length > 0 && (
          <Btn kind="quiet" disabled={saving || busy} onClick={undo}>
            <Undo2 size={15} /> Annuler {history.at(-1)?.label}
          </Btn>
        )}
      </div>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {(conflict || newerVersion) && (
        <section className="editor-conflict" role="alert">
          <b>Une version plus récente de ce PRC est disponible.</b>
          <p>
            Vos modifications locales sont conservées. Chargez la version
            récente avant d’enregistrer pour préserver le travail de l’autre
            professeur.
          </p>
          <Btn
            kind="outline"
            disabled={saving || busy}
            onClick={() => void loadLatest()}
          >
            Charger la version récente
          </Btn>
        </section>
      )}
      {step !== "prepare" && canManageSessions && !query.data?.archived && (
        <section
          className="panel-card editor-workflow-actions"
          aria-label="Actions du PRC"
        >
          {step === "students" && (
            <Link
              className="btn btn-primary"
              href={`/seances?new=1&prcId=${encodeURIComponent(prcId)}`}
            >
              Préparer une séance avec ce PRC
            </Link>
          )}
          {(step === "students" ||
            (step === "panel" &&
              (dirty || !query.data?.workflow?.panelLaunchId))) && (
            <label className="student-delivery">
              <span id="editor-delivery-label">
                {step === "students"
                  ? "Modalité du groupe étudiant"
                  : "Modalité du panel expert"}
              </span>
              <select
                aria-labelledby="editor-delivery-label"
                value={step === "students" ? deliveryMode : panelMode}
                disabled={saving || busy}
                onChange={(event) => {
                  const mode =
                    event.target.value === "asynchronous"
                      ? "asynchronous"
                      : "synchronous";
                  if (step === "students") setDeliveryMode(mode);
                  else setPanelMode(mode);
                }}
              >
                <option value="synchronous">Synchrone</option>
                <option value="asynchronous">Asynchrone</option>
              </select>
            </label>
          )}
          <Btn
            kind={step === "students" ? "outline" : "primary"}
            disabled={saving || busy || conflict}
            onClick={next}
          >
            {dirty ? "Enregistrer puis continuer" : workflowLabel(step)}{" "}
            <ArrowRight size={15} />
          </Btn>
          <Btn
            kind="outline"
            disabled={saving || busy || conflict}
            onClick={() => launch("trial")}
          >
            <FlaskConical size={16} /> Tester comme participant
          </Btn>
          {step === "students" && query.data?.workflow?.panelLaunchId && (
            <Link
              className="library-text-link"
              href={`/activity/${query.data.workflow.panelLaunchId}`}
            >
              Consulter ou personnaliser le barème du corrigé
            </Link>
          )}
        </section>
      )}
      {sharingOpen && !isNew && <Sharing prcId={prcId} />}

      {query.data?.isDemo && canManageSessions && (
        <DemoStudentSessions
          document={query.data}
          blocked={dirty || saving || busy || conflict || newerVersion}
        />
      )}

      {trial && (
        <section className="trial-banner" role="status">
          <FlaskConical size={24} />
          <div>
            <b>Votre lancement d’essai est prêt</b>
            <p>
              Il utilise le vrai questionnaire, mais ses copies sont exclues des
              panels et corrigés réels. Code : <strong>{trial.code}</strong>.
            </p>
            <a
              className="trial-link"
              href={trial.invitationUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Ouvrir le questionnaire d’essai <ArrowRight size={15} />
            </a>
            <Link
              className="library-text-link"
              href={`/activity/${trial.launch.id}`}
            >
              Voir le suivi de l’essai
            </Link>
          </div>
        </section>
      )}
      {preview && (
        <CasePreview
          title="Prévisualisation du questionnaire"
          data={{
            ...form,
            diagnostics: form.diagnostics.map((label, index) => ({
              id: `preview-diagnostic-${index}`,
              label,
            })),
            demonstrationLabel: query.data?.isDemo
              ? "Démonstration — données fictives"
              : undefined,
          }}
        />
      )}
      <form
        id="prc-form"
        onSubmit={submitSave}
        className="editor-layout prc-editor-form"
      >
        <fieldset
          className="editor-main editor-fieldset"
          disabled={saving || busy}
        >
          <section className="panel-card editor-card">
            <div className="editor-section-head">
              <span className="step-number">01</span>
              <div>
                <h2>Le cas clinique</h2>
              </div>
            </div>
            <Input
              id="prc-name"
              label="Nom du PRC"
              maxLength={160}
              value={form.name}
              onChange={(event) => update("name", event.target.value)}
              placeholder="Ex. Toux"
            />
            <Area
              id="prc-scenario"
              label="Scénario clinique"
              maxLength={20000}
              rows={5}
              value={form.scenario}
              onChange={(event) => update("scenario", event.target.value)}
              placeholder="Présentez la situation, les antécédents et le contexte de consultation…"
            />
            <details className="editor-advanced">
              <summary>Consignes aux participants</summary>
              <Area
                label="Consignes"
                maxLength={5000}
                rows={4}
                value={form.instructions}
                onChange={(event) => update("instructions", event.target.value)}
              />
            </details>
          </section>
          <section
            className="panel-card editor-card"
            id="prc-diagnostics"
            tabIndex={-1}
          >
            <div className="editor-section-head">
              <span className="step-number">02</span>
              <div>
                <h2>Diagnostics proposés</h2>
                <p>
                  {extended
                    ? "Au moins 4 diagnostics distincts, idéalement 6."
                    : "Au moins deux diagnostics distincts."}{" "}
                  · {diagnosticCount} renseignés
                </p>
              </div>
            </div>
            <ol className="clinical-input-list">
              {form.diagnostics.map((diagnostic, index) => (
                <li className="clinical-row-fields" key={index}>
                  <span className="clinical-row-number" aria-hidden="true">
                    {index + 1}.
                  </span>
                  <textarea
                    rows={1}
                    value={diagnostic}
                    maxLength={240}
                    onChange={(event) =>
                      update(
                        "diagnostics",
                        form.diagnostics.map((value, position) =>
                          position === index ? event.target.value : value,
                        ),
                      )
                    }
                    placeholder={`Diagnostic ${index + 1}`}
                    aria-label={`Diagnostic ${index + 1}`}
                    data-testid={`input-diagnostic-${index}`}
                  />
                  <div className="obs-order">
                    <button
                      type="button"
                      aria-label={`Supprimer le diagnostic ${index + 1}`}
                      onClick={() => {
                        remember({
                          label: "la suppression du diagnostic",
                          diagnostics: [...form.diagnostics],
                        });
                        update(
                          "diagnostics",
                          form.diagnostics.filter(
                            (_, position) => position !== index,
                          ),
                        );
                      }}
                    >
                      <X size={16} />
                    </button>
                  </div>
                </li>
              ))}
            </ol>
            <button
              type="button"
              className="add-row"
              onClick={() => update("diagnostics", [...form.diagnostics, ""])}
            >
              <Plus size={15} /> Ajouter un diagnostic
            </button>
          </section>
          <section
            className="panel-card editor-card"
            id="prc-observations"
            tabIndex={-1}
          >
            <div className="editor-section-head">
              <span className="step-number">03</span>
              <div>
                <h2>Données cliniques</h2>
                <p>
                  {extended
                    ? "Au moins 20 données cliniques, idéalement 25."
                    : "Au moins cinq données pour lancer le panel."}{" "}
                  · {observationCount} renseignées
                </p>
              </div>
            </div>
            <ol className="clinical-input-list">
              {form.observations.map((observation, index) => (
                <li key={observation.id} className="clinical-row-fields">
                  <span className="clinical-row-number" aria-hidden="true">
                    {index + 1}.
                  </span>
                  <textarea
                    id={`editor-observation-${observation.id}`}
                    aria-label={`Texte de l’observation ${index + 1}`}
                    rows={1}
                    maxLength={10000}
                    value={observation.text}
                    onChange={(event) =>
                      update(
                        "observations",
                        form.observations.map((row) =>
                          row.id === observation.id
                            ? { ...row, text: event.target.value }
                            : row,
                        ),
                      )
                    }
                  />
                  {(!observation.placeholder || observation.text.trim()) && (
                    <div className="obs-order">
                      <button
                        type="button"
                        disabled={index === 0}
                        aria-label={`Monter l’observation ${index + 1}`}
                        onClick={() => move(index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={index === form.observations.length - 1}
                        aria-label={`Descendre l’observation ${index + 1}`}
                        onClick={() => move(index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        aria-label={`Supprimer l’observation ${index + 1}`}
                        onClick={() => {
                          remember({
                            label: "la suppression de l’observation",
                            observations: structuredClone(form.observations),
                          });
                          update(
                            "observations",
                            normalizeOrder(
                              form.observations.filter(
                                (row) => row.id !== observation.id,
                              ),
                            ),
                          );
                        }}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ol>
            <button
              type="button"
              className="add-row"
              disabled={form.observations.length >= 200}
              onClick={addObservation}
            >
              <Plus size={15} /> Ajouter une ligne
            </button>
          </section>
        </fieldset>
      </form>
      {!isNew && (
        <details className="panel-card editor-history" id="history">
          <summary>Historique des lancements</summary>
          {query.data?.launches?.length ? (
            <div className="history-list">
              {query.data.launches.map((launch) => (
                <Link href={`/activity/${launch.id}`} key={launch.id}>
                  <span>
                    <b>{launch.name || form.name}</b>
                    <small>
                      {launch.isTrial
                        ? "Essai isolé"
                        : launch.role === "panel"
                          ? "Panel"
                          : "Groupe étudiant"}{" "}
                      · {dateLabel(launch.createdAt)} · Version{" "}
                      {launch.caseVersion || "—"}
                    </small>
                  </span>
                  <span>
                    {launch.submissionCount}/{launch.participantCount} copies ·{" "}
                    {launch.status}
                  </span>
                  <ArrowRight size={16} />
                </Link>
              ))}
            </div>
          ) : (
            <p>Aucun lancement.</p>
          )}
        </details>
      )}
    </AuthenticatedPage>
  );
}

export function CheckLine({ ok, text }: { ok: boolean; text: string }) {
  return (
    <div className={ok ? "checkline done" : "checkline"}>
      <span>{ok ? <Check size={12} /> : "·"}</span>
      {text}
    </div>
  );
}
