import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Copy,
  ExternalLink,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { Link, Redirect, useLocation, useParams } from "wouter";
import { QRCodeSVG } from "qrcode.react";
import { ShortJoinAddress, TestParticipantAccess } from "./ParticipantAccess";
import { AttendanceManager } from "./Attendance";
import {
  getGetCurrentUserQueryKey,
  useGetCurrentUser,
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
  Status,
} from "../app/ui";
import { dateLabel, getError } from "../app/utils";
import "./activity.css";
import { ProfessorJourney } from "./ProfessorJourney";
import { GradeDistribution } from "./GradeDistribution";
import { StudentChoiceAnalysis } from "./StudentChoiceAnalysis";
import { RevealedClinicalHistograms } from "./ChoiceHistograms";
import { RubricEditor } from "./RubricEditor";
import {
  CasePresentation,
  LiveSessionControls,
  SynchronousCockpit,
  SessionCountdown,
} from "./LiveSession";
import {
  DiscussionControls,
  HypothesisComparison,
  MaximumScoreGuide,
} from "./StudentReview";

type Role = "main" | "alternative";
type Aggregate = {
  totalSubmissions?: number;
  minimumPanelSize?: number;
  diagnostics?: any[];
  distributions?: any[];
};
const stages = [
  ["mainDiagnostic", "Impressions cliniques"],
  ["mainArguments", "Arguments des principales"],
  ["alternativeDiagnostic", "Impressions cliniques alternatives"],
  ["alternativeArguments", "Arguments des alternatives"],
  ["reference", "Corrigé et explications"],
] as const;

function useVisible() {
  const [visible, setVisible] = useState(
    () => document.visibilityState !== "hidden",
  );
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}
function percent(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value.toLocaleString("fr-CA", { maximumFractionDigits: 1 })} %`
    : "—";
}

export function ResultsSummary({
  data,
}: {
  data: Aggregate | null | undefined;
}) {
  return data ? (
    <AggregateComparison panel={data} />
  ) : (
    <p className="inline-empty">Aucun résultat disponible.</p>
  );
}

export function AggregateComparison({
  panel,
  classroom,
  caseData,
  reveals,
}: {
  panel?: Aggregate | null;
  classroom?: Aggregate | null;
  caseData?: any;
  reveals?: any;
}) {
  const [role, setRole] = useState<Role>("main");
  const [diagnosticId, setDiagnosticId] = useState("");
  const received = [
    ...(panel?.diagnostics ?? []),
    ...(classroom?.diagnostics ?? []),
  ];
  const diagnostics = [
    ...new Map<string, any>(
      (received.length ? received : (caseData?.diagnostics ?? [])).map(
        (d: any) =>
          [
            String(d.diagnosticId ?? d.id),
            { ...d, diagnosticId: d.diagnosticId ?? d.id },
          ] as [string, any],
      ),
    ).values(),
  ];
  const selected =
    diagnostics.find((d) => d.diagnosticId === diagnosticId) ?? diagnostics[0];
  const selectedId = selected?.diagnosticId;
  const main = role === "main";
  const countKey = main ? "mainCount" : "alternativeCount";
  const percentKey = main ? "mainPercent" : "alternativePercent";
  const diagnosticVisible =
    !reveals || !!reveals[main ? "mainDiagnostic" : "alternativeDiagnostic"];
  const argumentsVisible =
    !reveals || !!reveals[main ? "mainArguments" : "alternativeArguments"];
  const panelDistribution = panel?.distributions?.find(
    (row) => row.role === role && row.diagnosticId === selectedId,
  );
  const classDistribution = classroom?.distributions?.find(
    (row) => row.role === role && row.diagnosticId === selectedId,
  );
  const observationIds = [
    ...new Set<string>(
      [
        ...(panelDistribution?.observations ?? []),
        ...(classDistribution?.observations ?? []),
      ].map((row) => row.observationId),
    ),
  ];
  const label = (id: string) =>
    panelDistribution?.observations?.find(
      (row: any) => row.observationId === id,
    )?.label ||
    classDistribution?.observations?.find(
      (row: any) => row.observationId === id,
    )?.label ||
    caseData?.observations?.find((row: any) => row.id === id)?.text ||
    id;
  return (
    <div className="prc-aggregate">
      <div className="aggregate-denominators">
        <span>
          Panel : <b>{panel?.totalSubmissions ?? 0}</b> copies définitives
        </span>
        {classroom && (
          <span>
            Classe : <b>{classroom.totalSubmissions ?? 0}</b> copies définitives
          </span>
        )}
      </div>
      <label className="field">
        <span>Rôle de l’impression clinique</span>
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          <option value="main">Principale</option>
          <option value="alternative">Alternative</option>
        </select>
      </label>
      {diagnosticVisible ? (
        <div className="activity-table-scroll">
          <table className="activity-table">
            <caption>
              Choix diagnostiques — pourcentages sur toutes les copies
              définitives de chaque groupe
            </caption>
            <thead>
              <tr>
                <th>Diagnostic</th>
                {classroom && <th>Classe</th>}
                <th>Panel</th>
              </tr>
            </thead>
            <tbody>
              {diagnostics.map((d) => {
                const c = classroom?.diagnostics?.find(
                  (row) => row.diagnosticId === d.diagnosticId,
                );
                const p = panel?.diagnostics?.find(
                  (row) => row.diagnosticId === d.diagnosticId,
                );
                return (
                  <tr key={d.diagnosticId}>
                    <th scope="row">{d.label || d.diagnosticId}</th>
                    {classroom && (
                      <td>
                        {c?.[countKey] ?? "—"}{" "}
                        <small>({percent(c?.[percentKey])})</small>
                      </td>
                    )}
                    <td>
                      {p?.[countKey] ?? "—"}{" "}
                      <small>({percent(p?.[percentKey])})</small>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="stage-wait">
          Les impressions cliniques {main ? "principales" : "alternatives"}{" "}
          n’ont pas encore été révélées.
        </p>
      )}
      {argumentsVisible ? (
        <>
          <label className="field">
            <span>Diagnostic à comparer</span>
            <select
              value={selectedId ?? ""}
              onChange={(e) => setDiagnosticId(e.target.value)}
            >
              {diagnostics.map((d) => (
                <option key={d.diagnosticId} value={d.diagnosticId}>
                  {d.label || d.diagnosticId}
                </option>
              ))}
            </select>
          </label>
          <p className="denominator-note">
            Pour ce diagnostic et ce rôle : panel N ={" "}
            <b>{panelDistribution?.expertCount ?? 0}</b>
            {classroom && (
              <>
                {" "}
                ; classe N = <b>{classDistribution?.expertCount ?? 0}</b>
              </>
            )}
            . Les pourcentages ci-dessous utilisent ces dénominateurs.
          </p>
          {observationIds.length ? (
            <div className="comparison-list">
              {observationIds.map((id) => (
                <section className="comparison-observation" key={id}>
                  <h4>{label(id)}</h4>
                  {classroom && (
                    <DirectionBar
                      label="Classe"
                      distribution={classDistribution}
                      observationId={id}
                    />
                  )}
                  <DirectionBar
                    label="Panel"
                    distribution={panelDistribution}
                    observationId={id}
                  />
                </section>
              ))}
            </div>
          ) : (
            <p className="inline-empty">
              Aucune distribution disponible pour ce diagnostic dans ce rôle.
            </p>
          )}
        </>
      ) : (
        <p className="stage-wait">
          Les arguments {main ? "principaux" : "alternatifs"} n’ont pas encore
          été révélés.
        </p>
      )}
    </div>
  );
}
function DirectionBar({
  label,
  distribution,
  observationId,
}: {
  label: string;
  distribution: any;
  observationId: string;
}) {
  const row = distribution?.observations?.find(
    (item: any) => item.observationId === observationId,
  );
  const n = distribution?.expertCount ?? 0;
  const values = [
    Number(row?.positive ?? 0),
    Number(row?.negative ?? 0),
    Number(row?.notSelected ?? 0),
  ];
  const labels = ["En faveur (+)", "En défaveur (−)", "Non sélectionnée"];
  return (
    <div className="direction-comparison">
      <b>
        {label} <small>N = {n}</small>
      </b>
      <div className="direction-stack" aria-hidden="true">
        {values.map((value, i) => (
          <span
            key={i}
            className={`direction-${i}`}
            style={{ width: `${n ? (value / n) * 100 : 0}%` }}
          />
        ))}
      </div>
      <div className="direction-values">
        {values.map((value, i) => (
          <span key={i}>
            <i className={`direction-${i}`} aria-hidden="true" />
            {labels[i]} : <b>{value}</b> ({percent(n ? (value / n) * 100 : 0)})
          </span>
        ))}
      </div>
    </div>
  );
}

function ActivityFrame({
  actions,
  embedded,
  children,
}: {
  actions: AppActions;
  embedded: boolean;
  children: ReactNode;
}) {
  return embedded ? (
    <>{children}</>
  ) : (
    <AuthenticatedPage actions={actions}>{children}</AuthenticatedPage>
  );
}
export function ActivityPage({
  actions,
  activityId,
  embedded = false,
  sessionAccess,
}: {
  actions: AppActions;
  activityId?: string;
  embedded?: boolean;
  sessionAccess?: {
    code: string;
    caseLabel?: string;
    attendance?: ReactNode;
    continuation?: ReactNode;
  };
}) {
  const { launchId: paramId = "" } = useParams<{ launchId: string }>();
  const launchId = activityId ?? paramId;
  const visible = useVisible();
  const qc = useQueryClient();
  const launch = useQuery({
    queryKey: ["activity", launchId],
    queryFn: () => api<any>(`/api/launches/${launchId}`),
    enabled: !!launchId,
    refetchInterval: (query) =>
      visible && query.state.data?.status === "open" ? 5000 : false,
    refetchIntervalInBackground: false,
  });
  const l = launch.data;
  const panel = useQuery({
    queryKey: ["activity-panel", launchId],
    queryFn: () => api<Aggregate>(`/api/launches/${launchId}/panel-results`),
    enabled: !!l && l.role === "panel" && l.status !== "open",
    retry: false,
  });
  const results = useQuery({
    queryKey: ["activity-results", launchId],
    queryFn: () => api<any>(`/api/launches/${launchId}/results`),
    enabled: !!l && l.role === "students" && l.status !== "open",
    retry: false,
  });
  const [invitation, setInvitation] = useState<{
    url: string;
    code: string;
  } | null>(null);
  const [showAccess, toggleAccess] = useAccessDisplay(launchId);
  const [invitationName, setInvitationName] = useState("");
  const [explanation, setExplanation] = useState("");
  const [minimum, setMinimum] = useState("5");
  const [error, setError] = useState("");
  const [rubricDirty, setRubricDirty] = useState(false);
  const reference = l?.reference;
  useEffect(() => {
    if (reference) {
      setExplanation(reference.explanation ?? "");
      setMinimum(String(reference.minimumPanelSize ?? 5));
    }
  }, [reference?.status, reference?.explanation, reference?.minimumPanelSize]);
  const mutate = useMutation({
    mutationFn: ({ suffix, data }: { suffix: string; data?: any }) =>
      api<any>(`/api/launches/${launchId}/${suffix}`, "POST", data ?? {}),
    onSuccess: async () => {
      setError("");
      await qc.invalidateQueries({ queryKey: ["teaching-session"] });
      await Promise.all(
        ["activity", "activity-panel", "activity-results"].map((key) =>
          qc.invalidateQueries({ queryKey: [key, launchId] }),
        ),
      );
    },
    onError: (e) => setError(getError(e)),
  });
  const run = (suffix: string, data?: any) => mutate.mutate({ suffix, data });
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      setError(
        "La copie automatique est indisponible. Sélectionnez le lien affiché.",
      );
    }
  };
  if (launch.isPending)
    return (
      <ActivityFrame actions={actions} embedded={embedded}>
        <Loading label="Ouverture de l’activité…" />
      </ActivityFrame>
    );
  if (!l || launch.isError)
    return (
      <ActivityFrame actions={actions} embedded={embedded}>
        <ErrorBox
          message={getError(launch.error)}
          retry={() => launch.refetch()}
        />
      </ActivityFrame>
    );
  if (!embedded && l.teachingSession && l.status === "open")
    return <Redirect to={`/seances/${l.teachingSession.id}`} />;
  const name = l.case?.name || l.prcName || l.name;
  const submitted = Number(l.submissionCount ?? 0),
    participants = Number(l.participantCount ?? 0),
    unsent = Math.max(0, participants - submitted);
  const displayCode = sessionAccess?.code ?? l.teachingSession?.code ?? l.code;
  const accessUrl = new URL(
    `/join/${encodeURIComponent(displayCode)}`,
    window.location.origin,
  ).toString();
  const validated =
    reference?.status === "validated" || l.referenceStatus === "validated";
  const closed = l.status !== "open",
    busy = mutate.isPending;
  const guided = l.role === "students" && l.guidedReview;
  const asynchronous = guided && l.deliveryMode === "asynchronous";
  const liveSession = l.liveSession;
  const close = () => {
    if (
      window.confirm(
        `Fermer définitivement cette collecte ? ${unsent} copie(s) restent non soumises. Elles conserveront ce statut, sans recevoir une note de zéro.`,
      )
    )
      run("close");
  };
  const reveal = (key: string, checked: boolean) =>
    run("reveal", { [key]: checked });
  const createInvitation = () =>
    mutate.mutate(
      {
        suffix: "invitations",
        data: { name: invitationName.trim() || "Expert invité" },
      },
      {
        onSuccess: (data) => {
          setInvitation(data);
          setInvitationName("");
        },
      },
    );
  const publication =
    l.role === "students" ? (
      <section className="publish-row" id="activity-publication" tabIndex={-1}>
        <div>
          <b>Terminer la révision et partager le bilan</b>
          <p>
            Chaque étudiant voit sa note sur {l.grading?.maximum ?? 20} et la
            distribution anonyme du groupe.
            {asynchronous &&
              " Le corrigé individuel reste disponible dès la soumission ; le bilan collectif attend votre publication."}
            Les {unsent} copies non soumises restent sans note.
          </p>
        </div>
        <Btn
          disabled={
            busy ||
            !closed ||
            !validated ||
            submitted === 0 ||
            l.status === "published"
          }
          onClick={() => run("publish")}
        >
          <ShieldCheck size={15} />{" "}
          {l.status === "published"
            ? "Résultats publiés"
            : "Publier les résultats"}
        </Btn>
      </section>
    ) : null;
  const discussionControls = (compact = false) =>
    results.isPending ? (
      <Loading />
    ) : results.isError ? (
      <ErrorBox
        message="La discussion n’a pas pu être chargée."
        retry={() => results.refetch()}
      />
    ) : (
      <div id="activity-review-controls" tabIndex={-1}>
        <DiscussionControls
          compact={compact}
          discussion={results.data?.discussion}
          reveals={l.reveals ?? {}}
          busy={busy || l.status === "published"}
          onAction={(data) => run("discussion", data)}
        />
      </div>
    );
  return (
    <ActivityFrame actions={actions} embedded={embedded}>
      {!embedded && (
        <div className="back-heading">
          <Link href={`/prc/${l.prcId}`} className="back-link">
            <ArrowLeft size={15} /> Revenir au PRC
          </Link>
          {!asynchronous && (
            <a
              className="btn btn-outline projection-link"
              href={`/projection/${launchId}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={16} /> Ouvrir la projection
            </a>
          )}
        </div>
      )}
      <SectionTitle
        eyebrow={
          l.isTrial
            ? "LANCEMENT D’ESSAI ISOLÉ"
            : l.role === "panel"
              ? "RECUEILLIR LE PANEL"
              : "ANIMER AVEC LES ÉTUDIANTS"
        }
        title={name}
        aside={<Status value={l.status} phase={l.liveSession?.phase} />}
      />
      {l.role === "panel" && !l.isTrial && !embedded && (
        <ProfessorJourney
          compact
          step={validated ? "students" : closed ? "reference" : "panel"}
        >
          {validated && (
            <Link
              className="btn btn-primary"
              href={`/seances?new=1&prcId=${encodeURIComponent(l.prcId)}`}
              onClick={(event) => {
                if (rubricDirty) {
                  event.preventDefault();
                  setError(
                    "Enregistrez le barème modifié avant de préparer la séance.",
                  );
                }
              }}
            >
              Préparer une séance avec ce PRC
            </Link>
          )}
        </ProfessorJourney>
      )}
      <p className="activity-context">
        {l.role === "panel" ? "Panel d’experts" : "Groupe étudiant"} ·{" "}
        {dateLabel(l.createdAt)}
        {l.isTrial &&
          " · Les copies de cet essai ne peuvent pas devenir un corrigé réel."}
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!liveSession && (
        <div className="activity-info">
          <div>
            <span>CODE D’ACCÈS</span>
            <b className="mono">{displayCode}</b>
          </div>
          <div>
            <span>PARTICIPANTS AYANT REJOINT</span>
            <b>{participants}</b>
          </div>
          <div>
            <span>SOUMISSIONS</span>
            <b>{submitted}</b>
          </div>
          <div>
            <span>NON SOUMISES</span>
            <b>{unsent}</b>
          </div>
        </div>
      )}
      {closed && l.case && (
        <details className="panel-card">
          <summary>Revoir le cas clinique</summary>
          <CasePresentation data={l.case} />
        </details>
      )}
      {l.role === "students" && (
        <MaximumScoreGuide
          scoringVersion={l.scoringVersion}
          grading={l.grading}
        />
      )}
      {liveSession && (
        <SynchronousCockpit
          caseLabel={sessionAccess?.caseLabel}
          attendance={sessionAccess?.attendance}
          continuation={closed ? sessionAccess?.continuation : null}
          inlineClosedControls={guided && closed && !asynchronous}
          phase={liveSession.phase}
          status={l.status}
          role={l.role}
          validated={validated}
          comparisonVisible={!!l.reveals?.diagnosticComparison}
          corrected={l.reveals?.correctedDiagnosticIds?.length ?? 0}
          diagnosticCount={l.case?.diagnostics?.length ?? 0}
          code={displayCode}
          participants={participants}
          submitted={submitted}
          onClose={close}
          busy={busy}
        >
          {!closed && (
            <LiveSessionControls
              session={liveSession}
              showSteps={false}
              busy={busy}
              serverNow={l.serverNow}
              onAction={(data) => run("session", data)}
            />
          )}
          {guided &&
            closed &&
            !asynchronous &&
            l.status !== "published" &&
            discussionControls(true)}
          {closed && publication}
        </SynchronousCockpit>
      )}
      {(!liveSession || (closed && l.role === "panel" && validated)) && (
        <section className="next-command panel-card">
          <div>
            <div className="eyebrow">PROCHAINE ÉTAPE</div>
            <h2>
              {asynchronous
                ? "Les étudiants consultent leur corrigé dès la soumission"
                : guided && !closed
                  ? "Terminer le temps de réponse, puis comparer les impressions cliniques"
                  : !closed
                    ? "Recueillir les copies, puis fermer la collecte"
                    : l.role === "panel"
                      ? validated
                        ? "Le corrigé est validé : lancez un groupe étudiant depuis le PRC"
                        : reference?.status === "draft"
                          ? "Consulter les distributions et valider le corrigé"
                          : "Générer le corrigé à partir du panel fermé"
                      : l.status === "published"
                        ? "Les copies corrigées sont accessibles dans les espaces privés"
                        : "Révéler progressivement, puis publier les copies corrigées"}
            </h2>
          </div>
          {!closed && (
            <Btn kind="danger" disabled={busy} onClick={close}>
              {guided
                ? asynchronous
                  ? "Fermer les accès aux réponses"
                  : "Terminer le temps de réponse"
                : "Fermer la collecte"}
            </Btn>
          )}
          {closed && l.role === "panel" && validated && (
            <Link
              href={`/prc/${l.prcId}`}
              className="btn btn-primary"
              onClick={(event) => {
                if (rubricDirty) {
                  event.preventDefault();
                  setError(
                    "Enregistrez le barème modifié avant de lancer un groupe.",
                  );
                }
              }}
            >
              Lancer avec les étudiants
            </Link>
          )}
        </section>
      )}
      {liveSession && liveSession.phase !== "lobby" && (
        <Btn kind="outline" onClick={toggleAccess}>
          {showAccess ? "Masquer le code d’accès" : "Afficher le code d’accès"}
        </Btn>
      )}
      {(!liveSession || liveSession.phase === "lobby" || showAccess) &&
        (l.role === "students" || !closed || showAccess) && (
          <section className="access-card">
            <QRCodeSVG
              value={accessUrl}
              size={liveSession?.phase === "lobby" ? 224 : 132}
              level="M"
              title={
                l.role === "panel"
                  ? "Rejoindre le panel d’experts"
                  : "Rejoindre ce groupe étudiant"
              }
            />
            <div>
              <div className="eyebrow">
                {l.role === "panel"
                  ? "ACCÈS AU PANEL · SANS COMPTE"
                  : "ACCÈS ÉTUDIANT"}
              </div>
              <b>{displayCode}</b>
              <ShortJoinAddress />
              <p>
                <a href={accessUrl}>{accessUrl}</a>
              </p>
              <Btn kind="outline" onClick={() => copy(accessUrl)}>
                <Copy size={15} /> Copier le lien
              </Btn>
              {l.role === "panel" && (
                <p>
                  Partagez ce QR code ou ce lien avec tout le panel. Chaque
                  expert indique son nom, puis répond au cas. Le code peut aussi
                  être saisi sur la page d’accueil.
                </p>
              )}
            </div>
          </section>
        )}
      {!embedded &&
        l.role === "students" &&
        l.deliveryMode !== "asynchronous" &&
        !l.isTrial && (
          <AttendanceManager
            key={`attendance-${launchId}`}
            kind="launches"
            id={launchId}
            name={name}
          />
        )}
      {!embedded && !l.isTrial && (
        <TestParticipantAccess
          key={launchId}
          launchId={launchId}
          caseLabel={name}
        />
      )}
      {l.role === "panel" && !closed && !l.teachingSession && !embedded && (
        <section className="panel-card">
          <h2>Invitation individuelle (facultative)</h2>
          <p>
            Pour un expert à distance, créez un lien personnel qui permet de
            retrouver sa copie depuis un autre navigateur. Aucun compte à créer.
          </p>
          <form
            className="invitation-form"
            onSubmit={(e) => {
              e.preventDefault();
              createInvitation();
            }}
          >
            <Input
              label="Nom de l’invitation"
              value={invitationName}
              maxLength={160}
              onChange={(e) => setInvitationName(e.target.value)}
              placeholder="Ex. Expert 1"
            />
            <Btn type="submit" disabled={busy}>
              <Users size={15} /> Créer une invitation
            </Btn>
          </form>
        </section>
      )}
      {invitation && (
        <section className="invitation-banner">
          <QRCodeSVG
            value={new URL(invitation.url, window.location.origin).toString()}
            size={108}
            level="M"
            title="Invitation individuelle au panel"
          />
          <div>
            <b>Invitation individuelle créée</b>
            <p>
              <a href={invitation.url}>
                {new URL(invitation.url, window.location.origin).toString()}
              </a>
            </p>
            <Btn
              kind="outline"
              onClick={() =>
                copy(new URL(invitation.url, window.location.origin).toString())
              }
            >
              Copier l’invitation
            </Btn>
          </div>
          <Btn kind="quiet" onClick={() => setInvitation(null)}>
            <X size={16} /> Fermer
          </Btn>
        </section>
      )}
      {!guided && closed && (
        <section className="panel-card">
          <h2>
            {l.role === "panel"
              ? "Distributions du panel"
              : "Comparer la classe et le panel"}
          </h2>
          {!closed ? (
            <p className="stage-wait">
              Les résultats collectifs restent masqués pendant la collecte.
              Seuls les effectifs de participation sont actualisés.
            </p>
          ) : (panel.isPending && l.role === "panel") ||
            (results.isPending && l.role === "students") ? (
            <Loading />
          ) : (panel.isError && l.role === "panel") ||
            (results.isError && l.role === "students") ? (
            <ErrorBox
              message="Les distributions n’ont pas pu être chargées."
              retry={() => {
                panel.refetch();
                results.refetch();
              }}
            />
          ) : (
            <AggregateComparison
              panel={l.role === "panel" ? panel.data : results.data?.panel}
              classroom={
                l.role === "students" ? results.data?.class : undefined
              }
              caseData={l.case}
            />
          )}
        </section>
      )}
      {guided &&
        !closed &&
        (asynchronous || liveSession?.phase === "answering") && (
          <section className="panel-card">
            <h2>
              {asynchronous
                ? "Corrigé individuel automatique"
                : "Préparer la discussion"}
            </h2>
            <p>
              {asynchronous
                ? "Chaque étudiant ayant soumis voit ses deux réponses face aux experts et sa note. Les réponses de ses pairs restent privées."
                : "Terminez le temps de réponse pour figer les copies. Vous pourrez ensuite afficher la comparaison, puis corriger chaque diagnostic dans l’ordre des choix experts."}
            </p>
          </section>
        )}
      {guided &&
        closed &&
        !asynchronous &&
        (liveSession ? (
          results.isPending ? (
            <Loading />
          ) : results.isError ? (
            <ErrorBox
              message="Les résultats n’ont pas pu être chargés."
              retry={() => results.refetch()}
            />
          ) : (
            <HypothesisComparison
              charts={results.data?.discussion?.choiceHistograms}
            />
          )
        ) : (
          discussionControls()
        ))}
      {guided && closed && !asynchronous && l.reveals?.activeDiagnosticId && (
        <RevealedClinicalHistograms
          data={results.data?.discussion?.choiceHistograms}
          diagnosticId={l.reveals.activeDiagnosticId}
        />
      )}
      {guided && closed && asynchronous && (
        <section className="panel-card">
          <h2>Restitutions individuelles disponibles</h2>
          <p>
            Les étudiants ayant soumis disposent déjà de leur corrigé expert et
            de leur note. Les copies non soumises restent sans note.
          </p>
        </section>
      )}
      {closed && !guided && (
        <section
          className="panel-card"
          id="activity-review-controls"
          tabIndex={-1}
        >
          <h2>Révélation progressive</h2>
          <p>
            Ces étapes sont enregistrées sur le serveur et conservées après
            actualisation. Les notes privées restent masquées jusqu’à leur
            publication.
          </p>
          <div className="reveal-list">
            {stages.map(([key, label], index) => (
              <label className="toggle-line" key={key}>
                <span>
                  <b>
                    {index + 1}. {label}
                  </b>
                </span>
                <input
                  type="checkbox"
                  checked={!!l.reveals?.[key]}
                  disabled={busy}
                  onChange={(e) => reveal(key, e.target.checked)}
                  data-testid={`toggle-reveal-${key}`}
                />
              </label>
            ))}
          </div>
          <label className="top-diagnosis-option">
            <input
              type="checkbox"
              checked={!!l.reveals?.mainDiagnosticTopOnly}
              disabled={busy}
              onChange={(e) =>
                reveal("mainDiagnosticTopOnly", e.target.checked)
              }
            />{" "}
            Montrer d’abord l’impression clinique principale la plus fréquente
            (toutes les égalités sont conservées)
          </label>
          {l.role === "panel" && (
            <p>
              Les experts voient les tableaux anonymes du panel dès qu’ils
              soumettent leur copie. « Corrigé et explications » ajoute la
              référence validée et votre commentaire. Aucune note ne leur est
              attribuée.
            </p>
          )}
        </section>
      )}
      {l.role === "panel" && closed && !l.isTrial && (
        <section
          className="panel-card reference-card"
          id="activity-reference-controls"
          tabIndex={-1}
        >
          <div className="panel-heading">
            <h2>Établir le corrigé</h2>
            <Status
              value={reference?.status ?? l.referenceStatus ?? "à générer"}
            />
          </div>
          {reference?.rubric ? (
            <RubricEditor
              launchId={launchId}
              rubric={reference.rubric}
              suggestedRubric={reference.suggestedRubric}
              caseData={l.case}
              distributions={reference.distributions ?? []}
              onDirty={setRubricDirty}
            />
          ) : (
            <p>
              Générez le corrigé pour obtenir un barème proposé sur 15 points,
              personnalisable avant le lancement des étudiants.
            </p>
          )}
          {validated ? (
            <>
              <p className="reference-locked">
                Le corrigé clinique est validé et immuable. Il conserve les
                copies sources, les choix minoritaires et la version clinique
                utilisée.
              </p>
              <p>
                {reference?.explanation || "Aucune explication complémentaire."}
              </p>
            </>
          ) : (
            <div className="reference-controls">
              <Input
                label="Minimum de copies expertes définitives"
                type="number"
                min={1}
                max={100}
                value={minimum}
                onChange={(e) => setMinimum(e.target.value)}
              />
              <Btn
                kind={!reference ? "primary" : "outline"}
                disabled={
                  busy ||
                  submitted < Number(minimum) ||
                  !Number.isInteger(Number(minimum)) ||
                  Number(minimum) < 1
                }
                onClick={() =>
                  run("reference/generate", {
                    minimumPanelSize: Number(minimum),
                  })
                }
              >
                {reference ? "Régénérer le brouillon" : "Générer le corrigé"}
              </Btn>
              {submitted < Number(minimum) && (
                <p className="form-error">
                  {submitted} copie(s) définitive(s) pour un minimum de{" "}
                  {minimum}.
                </p>
              )}
              <Area
                label="Explication du professeur (facultative)"
                value={explanation}
                maxLength={5000}
                rows={4}
                onChange={(e) => setExplanation(e.target.value)}
              />
              <Btn
                kind={reference?.status === "draft" ? "primary" : "outline"}
                disabled={busy || rubricDirty || reference?.status !== "draft"}
                onClick={() => {
                  if (
                    window.confirm(
                      "Valider définitivement la référence clinique ? Le barème restera adaptable pour les prochains groupes ; les groupes ouverts conserveront leur version.",
                    )
                  )
                    run("reference/validate", { explanation });
                }}
              >
                Valider le corrigé
              </Btn>
            </div>
          )}
        </section>
      )}
      {l.role === "students" &&
        closed &&
        Array.isArray(results.data?.participants) && (
          <TeacherCopies
            participants={results.data.participants}
            grading={l.grading}
          />
        )}
      {closed && results.data?.gradeDistribution && (
        <GradeDistribution
          data={results.data.gradeDistribution}
          preview={l.status !== "published"}
        />
      )}
      {closed && l.role === "students" && !embedded && (
        <StudentChoiceAnalysis
          key={`choices-${launchId}`}
          cases={[{ id: launchId, name }]}
        />
      )}
      {!liveSession && publication}
      {!liveSession && sessionAccess?.continuation}
    </ActivityFrame>
  );
}

export function ScoringRule({
  scoring,
  newGroups = false,
}: {
  scoring?: any;
  newGroups?: boolean;
}) {
  return (
    <details className="scoring-rule" open>
      <summary>
        Barème pédagogique proposé — {scoring?.version || "V2"} · /20
      </summary>
      <p>
        Impression clinique : diagnostic 2 points + justification 8 points.
        Impression clinique alternative : diagnostic 2 points + justification 8
        points.
      </p>
      <p>
        {newGroups
          ? "Dans les nouveaux groupes guidés, les deux impressions cliniques les plus fréquentes du panel donnent le plein crédit diagnostique, ex æquo acceptés. Les impressions cliniques minoritaires gardent un crédit partiel. Les groupes déjà créés conservent leur barème. "
          : "Dans ce barème historique, un diagnostic est crédité lorsqu’au moins un expert l’a retenu dans le même rôle. "}
        La justification vaut <b>8 × R / C</b> : R est la somme des
        {scoring?.version === "V1"
          ? "effectifs experts"
          : "points attribués par les experts"}{" "}
        pour les données et signes choisis ; C est la somme des cinq plus grands
        maxima +/−, une valeur par donnée. Le nombre de choix de l’étudiant ne
        réduit pas C.
      </p>
      {scoring?.version !== "V1" && (
        <p>
          Les experts attribuent de 1 à 3 points à chacune des cinq données
          retenues par impression clinique. Les anciennes réponses sans
          pondération comptent pour un point. Les étudiants choisissent
          uniquement les signes +/−.
        </p>
      )}
      <p>
        Les désaccords et choix minoritaires sont conservés. Une impression
        clinique non représentée reçoit zéro ; un choix non crédité n’est pas
        automatiquement une erreur clinique. Cette règle est une proposition
        pédagogique, pas une norme universelle des PRC.
      </p>
    </details>
  );
}

function TeacherCopies({
  participants,
  grading,
}: {
  participants: any[];
  grading?: any;
}) {
  return (
    <details className="panel-card teacher-private-copies">
      <summary>
        Copies individuelles — consultation privée du professeur
      </summary>
      <p>
        Ce tableau n’apparaît jamais dans la projection collective. Les copies
        non soumises n’ont pas de note.
      </p>
      <div className="activity-table-scroll">
        <table className="activity-table">
          <thead>
            <tr>
              <th>Participant</th>
              <th>Copie</th>
              <th>Impression clinique /{grading?.mainDiagnosisMaximum ?? 2}</th>
              <th>Justification principale /{grading?.clinicalMaximum ?? 8}</th>
              <th>
                Impression clinique alternative /
                {grading?.alternativeDiagnosisMaximum ?? 2}
              </th>
              <th>
                Justification alternative /{grading?.clinicalMaximum ?? 8}
              </th>
              <th>Total /{grading?.maximum ?? 20}</th>
            </tr>
          </thead>
          <tbody>
            {participants.map((p, index) => (
              <tr key={p.id ?? index}>
                <th scope="row">{p.pseudonym}</th>
                <td>{p.state === "submitted" ? "Soumise" : "Non soumise"}</td>
                {[
                  "mainDiagnosis",
                  "mainJustification",
                  "alternativeDiagnosis",
                  "alternativeJustification",
                ].map((key) => (
                  <td key={key}>
                    {p.state === "submitted" &&
                    typeof p.components?.[key] === "number"
                      ? p.components[key].toLocaleString("fr-CA", {
                          maximumFractionDigits: 2,
                        })
                      : "—"}
                  </td>
                ))}
                <td>
                  {p.state === "submitted" && typeof p.score === "number"
                    ? p.score.toLocaleString("fr-CA", {
                        maximumFractionDigits: 2,
                      })
                    : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function useAccessDisplay(id: string) {
  const key = "prc:show-access:" + id;
  const [shown, setShown] = useState(() => localStorage.getItem(key) === "1");
  useEffect(() => {
    const refresh = () => setShown(localStorage.getItem(key) === "1");
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [key]);
  return [
    shown,
    () => {
      if (shown) localStorage.removeItem(key);
      else localStorage.setItem(key, "1");
      setShown(!shown);
    },
  ] as const;
}

export function ProjectionPage({
  activityId,
  sessionCode,
}: { activityId?: string; sessionCode?: string } = {}) {
  const { launchId: paramId = "" } = useParams<{ launchId: string }>();
  const launchId = activityId ?? paramId;
  const visible = useVisible();
  const projection = useQuery({
    queryKey: ["projection", launchId],
    queryFn: () => api<any>(`/api/launches/${launchId}/projection`),
    refetchInterval: visible ? 5000 : false,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const [showAccess, toggleAccess] = useAccessDisplay(launchId);
  const p = projection.data;
  if (projection.isPending)
    return (
      <main className="projection-page">
        <Loading label="Ouverture de la projection…" />
      </main>
    );
  if (!p || projection.isError)
    return (
      <main className="projection-page">
        <ErrorBox
          message="La projection est réservée au professeur propriétaire de ce PRC."
          retry={() => projection.refetch()}
        />
        <Link href="/login">Connexion enseignante</Link>
      </main>
    );
  return (
    <main className="projection-page">
      <header className="projection-header">
        <div>
          <p>PLAN DE RAISONNEMENT CLINIQUE · PROJECTION COLLECTIVE</p>
          <h1>{p.case?.name || p.launch?.name}</h1>
        </div>
        <div>
          <Status
            value={p.status || p.launch?.status}
            phase={p.launch?.liveSession?.phase}
          />
        </div>
      </header>
      <p className="projection-privacy">
        Vue collective : aucune identité, copie individuelle ou note personnelle
        n’est affichée.
      </p>
      {p.launch?.liveSession?.phase !== "lobby" && (
        <Btn kind="outline" onClick={toggleAccess}>
          {showAccess ? "Masquer le code d’accès" : "Afficher le code d’accès"}
        </Btn>
      )}
      {(p.launch?.liveSession?.phase === "lobby" || showAccess) && (
        <section
          className={`panel-card ${(p.status || p.launch?.status) === "open" ? "" : "projection-access-compact"}`}
          aria-label="Rejoindre la séance"
        >
          <h2>
            {(p.status || p.launch?.status) !== "open"
              ? "Accès et reprise de la séance"
              : p.launch?.liveSession?.phase === "lobby"
                ? "Bienvenue dans la séance"
                : p.launch?.liveSession?.phase === "case"
                  ? "Présentation du cas"
                  : "Réponses en cours"}
          </h2>
          <div className="projection-session-access">
            <QRCodeSVG
              value={new URL(
                `/join/${encodeURIComponent(sessionCode || p.launch?.teachingSession?.code || p.launch?.code || p.code)}`,
                window.location.origin,
              ).toString()}
              size={240}
              title="Rejoindre la séance"
            />
            <div>
              <span>
                Scannez le QR code ou saisissez le code sur la page d’accueil
              </span>
              <ShortJoinAddress />
              <p>
                <strong>
                  {sessionCode ||
                    p.launch?.teachingSession?.code ||
                    p.launch?.code ||
                    p.code}
                </strong>
              </p>
            </div>
          </div>
          <p>
            {p.launch?.participantCount ?? 0} personne(s) ont rejoint ·{" "}
            {p.launch?.submissionCount ?? 0} réponse(s) soumise(s).
          </p>
          <p>
            {(p.status || p.launch?.status) !== "open"
              ? "Les réponses sont fermées. Les participants peuvent retrouver leur propre copie dans le navigateur utilisé pour répondre."
              : p.launch?.liveSession?.phase === "lobby"
                ? "Le professeur présentera bientôt le cas. Les réponses ne sont pas encore ouvertes."
                : p.launch?.liveSession?.phase === "case"
                  ? "Prenez connaissance du cas. Attendez le signal du professeur pour répondre."
                  : "Les résultats restent masqués pendant la collecte."}
          </p>
        </section>
      )}
      {(p.status || p.launch?.status) === "open" ? (
        <>
          <SessionCountdown
            session={p.launch?.liveSession}
            serverNow={p.launch?.serverNow}
          />
          {p.launch?.liveSession?.phase !== "lobby" && p.case && (
            <CasePresentation data={p.case} />
          )}
        </>
      ) : p.launch?.guidedReview ? (
        <section className="panel-card">
          {p.discussion?.activeDiagnosticId ? (
            <>
              <details>
                <summary>
                  Revoir la comparaison des impressions cliniques
                </summary>
                <HypothesisComparison charts={p.discussion.choiceHistograms} />
              </details>
              <RevealedClinicalHistograms
                data={p.discussion.choiceHistograms}
                diagnosticId={p.discussion.activeDiagnosticId}
              />
            </>
          ) : p.discussion?.comparisonVisible ? (
            <HypothesisComparison charts={p.discussion.choiceHistograms} />
          ) : (
            <p>
              La comparaison des impressions cliniques sera affichée par le
              professeur.
            </p>
          )}
        </section>
      ) : (
        <section className="panel-card">
          <AggregateComparison
            panel={p.panel}
            classroom={p.role === "students" ? p.class : undefined}
            caseData={p.case}
            reveals={p.reveals || p.launch?.reveals}
          />
          {(p.reveals || p.launch?.reveals)?.reference && p.reference && (
            <section>
              <h2>Corrigé et explications</h2>
              <ScoringRule scoring={p.reference.scoring} />
              <p>
                {p.reference.explanation ||
                  "Aucune explication complémentaire."}
              </p>
            </section>
          )}
        </section>
      )}
      {(p.status || p.launch?.status) !== "open" && p.case && (
        <details className="panel-card">
          <summary>Revoir le cas clinique</summary>
          <CasePresentation data={p.case} />
        </details>
      )}
      {p.gradeDistribution && <GradeDistribution data={p.gradeDistribution} />}
      <footer>
        Les étapes affichées sont pilotées depuis l’écran d’animation du
        professeur.
      </footer>
    </main>
  );
}

export function ProtectedActivity({ actions }: { actions: AppActions }) {
  const current = useGetCurrentUser({
    query: { queryKey: getGetCurrentUserQueryKey(), retry: false },
  });
  const [, setLocation] = useLocation();
  useEffect(() => {
    if (!current.isLoading && !current.data?.user) setLocation("/login");
  }, [current.isLoading, current.data, setLocation]);
  if (current.isLoading || !current.data?.user)
    return (
      <div className="auth-page">
        <Loading label="Vérification de la session…" />
      </div>
    );
  return <ActivityPage actions={actions} />;
}
