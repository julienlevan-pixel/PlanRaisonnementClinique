import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Eye, Plus, Save, Undo2, X } from "lucide-react";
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
import { getError } from "../app/utils";
import { CasePreview } from "./CasePreview";
import { Sharing } from "./Sharing";
import "./student-review.css";
import { type Observation, type PrcDetail } from "./library-model";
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
      conflict ||
      loaded.current !== prcId ||
      query.data.version === baseVersion.current
    )
      return;
    setForm(fromDocument(query.data));
    baseVersion.current = query.data.version;
    setStatus("Version récente chargée");
  }, [query.data, dirty, saving, conflict, prcId]);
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
  const canPreview =
    preview ||
    !!form.scenario.trim() ||
    form.diagnostics.some((label) => label.trim()) ||
    form.observations.some((observation) => observation.text.trim());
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
        title={isNew ? "Nouveau PRC" : form.name || "PRC sans nom"}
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
      {sharingOpen && !isNew && <Sharing prcId={prcId} />}

      {preview && (
        <CasePreview
          title="Prévisualisation du questionnaire"
          data={{
            ...form,
            diagnostics: form.diagnostics.map((label, index) => ({
              id: `preview-diagnostic-${index}`,
              label,
            })),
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
              placeholder="Nom du PRC"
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
