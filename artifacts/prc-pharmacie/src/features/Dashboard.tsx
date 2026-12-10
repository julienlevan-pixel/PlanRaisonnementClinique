import { Activity, ArrowRight, ClipboardList, Plus } from "lucide-react";
import { Link } from "wouter";
import { ErrorBox, Loading } from "../app/ui";
import { dateLabel } from "../app/utils";
import { usePrcLibrary, type PrcSummary } from "./library-model";
import { useTeachingSessions } from "./TeachingSessions";
import "./dashboard.css";

const sessionLimit = 5;
const caseLimit = 3;

function caseStatus({ workflow }: PrcSummary) {
  if (workflow?.step === "students") return "Corrigé validé";
  if (workflow?.step === "reference") return "Corrigé à établir";
  if (workflow?.step === "panel")
    return workflow.panelLaunchId ? "Panel en cours" : "Prêt pour le panel";
  return "En préparation";
}

type DashboardRow = {
  id: string;
  title: string;
  href: string;
  status: string;
  highlighted: boolean;
  date?: string;
};

function DashboardList({
  title,
  newLabel,
  newHref,
  listHref,
  allLabel,
  empty,
  loading,
  retry,
  rows,
  icon: Icon,
}: {
  title: string;
  newLabel: string;
  newHref: string;
  listHref: string;
  allLabel?: string;
  empty: string;
  loading: boolean;
  retry?: () => void;
  rows: DashboardRow[];
  icon: typeof Activity;
}) {
  return (
    <section className="panel-card dashboard-list" aria-label={title}>
      <header>
        <h2>{title}</h2>
        <Link href={newHref} className="btn btn-outline">
          <Plus size={16} aria-hidden="true" /> {newLabel}
        </Link>
      </header>
      {loading ? (
        <Loading />
      ) : retry ? (
        <ErrorBox message="La liste est indisponible." retry={retry} />
      ) : rows.length ? (
        <ul>
          {rows.map((row) => (
            <li key={row.id}>
              <Link href={row.href} className="dashboard-row">
                <span className="dashboard-row-icon">
                  <Icon size={17} aria-hidden="true" />
                </span>
                <span className="dashboard-row-title">
                  <b>{row.title}</b>
                  {row.date && (
                    <time dateTime={row.date}>{dateLabel(row.date)}</time>
                  )}
                </span>
                <span
                  className="dashboard-row-status"
                  data-highlighted={row.highlighted}
                >
                  {row.status}
                </span>
                <ArrowRight size={17} aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="dashboard-empty">{empty}</p>
      )}
      {allLabel && (
        <Link href={listHref} className="dashboard-all">
          {allLabel} <ArrowRight size={16} aria-hidden="true" />
        </Link>
      )}
    </section>
  );
}

export function Dashboard() {
  const sessions = useTeachingSessions();
  const cases = usePrcLibrary();
  // The endpoint already orders sessions by creation date, most recent first.
  const teachingSessions = sessions.data ?? [];
  const orderedSessions = [
    ...teachingSessions.filter((session) => session.status === "open"),
    ...teachingSessions.filter((session) => session.status !== "open"),
  ];
  return (
    <div className="dashboard-overview">
      <DashboardList
        title="Mes séances"
        newLabel="Nouvelle séance"
        newHref="/seances?new=1"
        listHref="/seances"
        allLabel={
          orderedSessions.length > sessionLimit
            ? "Voir toutes mes séances"
            : undefined
        }
        empty="Aucune séance créée."
        loading={sessions.isPending}
        retry={sessions.isError ? () => sessions.refetch() : undefined}
        icon={ClipboardList}
        rows={orderedSessions.slice(0, sessionLimit).map((session) => ({
          id: session.id,
          title: session.name,
          href: `/seances/${session.id}`,
          status: session.status === "open" ? "En cours" : "Terminée",
          highlighted: session.status === "open",
          date: session.created_at,
        }))}
      />
      <DashboardList
        title="Mes cas"
        newLabel="Nouveau PRC"
        newHref="/prc/new"
        listHref="/prcs"
        allLabel="Voir tous mes cas"
        empty="Aucun cas dans votre bibliothèque."
        loading={cases.isPending}
        retry={cases.isError ? () => cases.refetch() : undefined}
        icon={Activity}
        rows={(cases.data ?? []).slice(0, caseLimit).map((prc) => ({
          id: prc.id,
          title: prc.name || "PRC sans nom",
          href: `/prc/${prc.id}`,
          status: caseStatus(prc),
          highlighted:
            prc.workflow?.step === "students" ||
            !!(prc.workflow?.step === "panel" && prc.workflow.panelLaunchId),
        }))}
      />
    </div>
  );
}
