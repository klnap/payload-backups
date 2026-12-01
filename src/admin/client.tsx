"use client";

import {
  Banner,
  Button,
  ConfirmationModal,
  Gutter,
  Link,
  Pill,
  useConfig,
  useModal,
} from "@payloadcms/ui";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import type { BackupExecutionResult } from "../core/executor.js";
import { PROTECTED_RECENT_SNAPSHOTS } from "../core/retention.js";
import {
  eventFieldName,
  NOTIFICATION_EVENTS,
  type NotificationEvent,
} from "../notifications/settings.js";

type Health = "healthy" | "degraded" | "failing" | "unknown";

type StatusData = {
  health: Health;
  checkedAt: string;
  lastSuccessfulSnapshot: { id: string; createdAt: string; ageSeconds: number } | null;
  lastAttempt: {
    status: "queued" | "processing" | "accepted" | "running" | "completed" | "failed" | "unknown";
    at: string;
    requestId?: string;
    runId?: string;
    runUrl?: string;
  } | null;
  nextRun: string | null;
  storage: { provider: string; engine: string };
  usage: {
    usedBytes: number | null;
    maxBytes: number | null;
    reservedBytes: number | null;
    remainingBytes: number | null;
    incompleteObjects: number | null;
  };
  retention: {
    policy: { daily?: number; weekly?: number; monthly?: number };
    retainedSnapshots: number | null;
  };
  scheduler: {
    name: string;
    status: string;
    lastDispatchAt: string | null;
    lastError: { category: string; at: string } | null;
  };
  runner: {
    autoRunConfigured: boolean;
    executor: string;
    executionMode: "local" | "remote";
    scheduleSource: string;
  };
  activeRun: boolean | null;
  encryption: string;
  access: { manage: boolean; download: boolean };
};

type SnapshotRow = {
  id: string;
  createdAt: string;
  sizeBytes: number;
  storedBytes: number;
  durationMs: number | null;
  status: string;
  verification: string;
  retention: string[];
  pinned: boolean;
  encryption: string;
  /** Set only for callers with manage access. `refusal` is the core's reason, or null when allowed. */
  deletion: { refusal: string | null } | null;
};

type SnapshotPage = {
  namespace: string;
  items: SnapshotRow[];
  totalDocs: number;
  nextCursor: string | null;
};

const PAGE_SIZE = 10;
const DELETE_MODAL = "backups-delete-snapshot";

type CleanupPreview = {
  remove: { snapshotId: string; storedBytes: number; createdAt: string }[];
  bytesReclaimed: number;
  keep: { snapshotId: string; reasons: string[] }[];
};

type Settings = {
  recipients: { email: string }[];
  events: Record<string, boolean>;
};

const HEALTH_LABEL: Record<Health, string> = {
  healthy: "Healthy",
  degraded: "Degraded",
  failing: "Failing",
  unknown: "Unknown",
};

const HEALTH_STYLE: Record<Health, "success" | "warning" | "error" | "light-gray"> = {
  healthy: "success",
  degraded: "warning",
  failing: "error",
  unknown: "light-gray",
};

const UNITS = ["B", "kB", "MB", "GB", "TB"];

/** Decimal (SI) bytes: 1 kB = 1000 B. */
export const formatBytes = (bytes: number | null | undefined): string => {
  if (bytes === null || bytes === undefined) return "unavailable";
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const shown = unit === 0 ? String(value) : value.toFixed(2);
  return `${shown} ${UNITS[unit]} (${bytes} bytes)`;
};

const formatAge = (seconds: number): string => {
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
};

const formatTime = (iso: string | null | undefined): string =>
  iso ? new Date(iso).toLocaleString() : "unavailable";

const RETENTION_LABEL: Record<string, string> = {
  recent: "recent",
  pinned: "pinned",
  daily: "daily",
  weekly: "weekly",
  monthly: "monthly",
  "removal-candidate": "removal candidate",
};

/** Wording for the core's refusal codes, shown before and after a delete attempt. */
const REFUSAL_TEXT: Record<string, string> = {
  pinned: "Pinned. Unpin the snapshot before deleting it.",
  "retention-floor": `One of the ${PROTECTED_RECENT_SNAPSHOTS} newest snapshots. Retention always keeps it.`,
  "not-committed": "Only committed snapshots can be deleted.",
  "not-found": "This snapshot no longer exists.",
};

const describeError = async (response: Response): Promise<string> => {
  if (response.status === 403) return "Access denied. Your account lacks the backup permission.";
  try {
    const body = (await response.json()) as { errors?: { message: string }[]; error?: string };
    return (
      body.errors?.[0]?.message ??
      (body.error ? REFUSAL_TEXT[body.error] : undefined) ??
      body.error ??
      `Request failed with status ${response.status}.`
    );
  } catch {
    return `Request failed with status ${response.status}.`;
  }
};

const useApi = () => {
  const { config } = useConfig();
  const api = `${config.serverURL}${config.routes.api}`;
  const request = useCallback(
    async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
      const response = await fetch(`${api}${path}`, {
        method,
        credentials: "include",
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await describeError(response));
      return response.json();
    },
    [api],
  );
  return { api, request, adminRoute: config.routes.admin };
};

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section
    aria-labelledby={`backups-${title.toLowerCase().replace(/\W+/g, "-")}`}
    style={{ marginBottom: "2.5rem" }}
  >
    <h2
      id={`backups-${title.toLowerCase().replace(/\W+/g, "-")}`}
      style={{ fontSize: "1.25rem", marginBottom: "0.75rem" }}
    >
      {title}
    </h2>
    {children}
  </section>
);

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <div style={{ marginBottom: "0.75rem" }}>
    <div style={{ color: "var(--theme-elevation-600)", fontSize: "0.85rem" }}>{label}</div>
    <div>{children}</div>
  </div>
);

const cellStyle = {
  padding: "0.5rem",
  borderBottom: "1px solid var(--theme-elevation-150)",
  textAlign: "left" as const,
  verticalAlign: "top" as const,
};

/** Client part of the Backups view: health, status, snapshots, actions and notification settings. */
export const BackupsClient = () => {
  const { api, request } = useApi();
  const [status, setStatus] = useState<StatusData | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<SnapshotPage | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  /** Cursors of the pages after the first, in order. The last entry is the current page's cursor. */
  const [trail, setTrail] = useState<string[]>([]);
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [remoteExecution, setRemoteExecution] = useState<BackupExecutionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [cleanup, setCleanup] = useState<CleanupPreview | null>(null);
  const [target, setTarget] = useState<SnapshotRow | null>(null);
  const { openModal } = useModal();
  const cursor = trail[trail.length - 1];
  // The cursor that produced the list on screen. Paging waits until it matches the current cursor.
  const [loadedCursor, setLoadedCursor] = useState<string | undefined>(undefined);

  const loadStatus = useCallback(async () => {
    try {
      const next = (await request("GET", "/payload-backups/status")) as StatusData;
      setStatus(next);
      const lastAttempt = next.lastAttempt;
      const requestId = lastAttempt?.requestId;
      if (next.runner.executionMode === "remote" && requestId) {
        setRemoteExecution((current) =>
          current?.requestId === requestId
            ? current
            : {
                requestId,
                state:
                  lastAttempt.status === "accepted" || lastAttempt.status === "running"
                    ? lastAttempt.status
                    : lastAttempt.status === "completed" || lastAttempt.status === "failed"
                      ? lastAttempt.status
                      : "unknown",
                ...(lastAttempt.runId && { runId: lastAttempt.runId }),
                ...(lastAttempt.runUrl && { runUrl: lastAttempt.runUrl }),
              },
        );
      }
      setStatusError(null);
    } catch (error) {
      setStatusError((error as Error).message);
    }
  }, [request]);

  const loadSnapshots = useCallback(async () => {
    const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    try {
      setSnapshots(
        (await request(
          "GET",
          `/payload-backups/snapshots?limit=${PAGE_SIZE}${query}`,
        )) as SnapshotPage,
      );
      setLoadedCursor(cursor);
      setSnapshotError(null);
    } catch (error) {
      setSnapshotError((error as Error).message);
    }
  }, [request, cursor]);

  const refresh = useCallback(async () => {
    await Promise.all([loadStatus(), loadSnapshots()]);
  }, [loadStatus, loadSnapshots]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // While a run is queued or processing, poll until it finishes.
  const running =
    status?.lastAttempt?.status === "queued" ||
    status?.lastAttempt?.status === "processing" ||
    status?.lastAttempt?.status === "accepted" ||
    status?.lastAttempt?.status === "running" ||
    remoteExecution?.state === "accepted" ||
    remoteExecution?.state === "running";
  const refreshRemoteExecution = useCallback(async () => {
    if (!remoteExecution) return;
    try {
      setRemoteExecution(
        (await request(
          "GET",
          `/payload-backups/executions/${encodeURIComponent(remoteExecution.requestId)}`,
        )) as BackupExecutionResult,
      );
    } catch {
      // Keep the last observed state visible when GitHub cannot be reached.
    }
  }, [remoteExecution, request]);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      void refresh();
      void refreshRemoteExecution();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [running, refresh, refreshRemoteExecution]);

  const act = async (
    label: string,
    work: () => Promise<unknown>,
    done: string | ((result: unknown) => string),
  ) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await work();
      setMessage({ type: "success", text: typeof done === "string" ? done : done(result) });
    } catch (error) {
      setMessage({ type: "error", text: `${label} failed: ${(error as Error).message}` });
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const createBackup = () =>
    act(
      "Create backup",
      async () => {
        const result = (await request("POST", "/payload-backups/create")) as {
          execution?: BackupExecutionResult;
        };
        setRemoteExecution(result.execution ?? null);
        return result;
      },
      (result) => {
        const execution = (result as { execution?: BackupExecutionResult }).execution;
        if (!execution) return "Backup queued. Status updates automatically.";
        if (execution.runUrl) {
          setRemoteExecution(execution);
        }
        switch (execution.state) {
          case "accepted":
            return "GitHub Actions accepted the request. The backup is not complete yet.";
          case "running":
            return "The backup is running on GitHub Actions.";
          case "completed":
            return "The backup completed.";
          case "failed":
            return "The GitHub Actions backup failed.";
          default:
            return "Dispatch outcome is unknown. Check GitHub Actions before retrying.";
        }
      },
    );

  const verify = (id: string) =>
    act(
      "Verify",
      () => request("POST", `/payload-backups/snapshots/${id}/verify`),
      `Snapshot ${id} integrity verified.`,
    );

  const setPinned = (id: string, pinned: boolean) =>
    act(
      pinned ? "Pin" : "Unpin",
      () => request("POST", `/payload-backups/snapshots/${id}/${pinned ? "pin" : "unpin"}`),
      pinned ? "Snapshot pinned." : "Snapshot unpinned.",
    );

  // The server runs the refusals first. The dialog opens only when the server allows the delete.
  const requestDelete = async (row: SnapshotRow) => {
    setBusy(true);
    setMessage(null);
    try {
      await request("GET", `/payload-backups/snapshots/${row.id}/delete-check`);
      setTarget(row);
      openModal(DELETE_MODAL);
    } catch (error) {
      setMessage({ type: "error", text: `Delete refused. ${(error as Error).message}` });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const previewCleanup = async () => {
    setBusy(true);
    setMessage(null);
    try {
      setCleanup((await request("GET", "/payload-backups/cleanup-preview")) as CleanupPreview);
    } catch (error) {
      setMessage({ type: "error", text: `Preview cleanup failed: ${(error as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const healthy = status?.health ?? "unknown";
  const manage = status?.access.manage ?? false;

  return (
    <Gutter>
      <h1 style={{ marginBottom: "1rem" }}>Backups</h1>
      <div aria-live="polite">
        {message ? <Banner type={message.type}>{message.text}</Banner> : null}
      </div>

      <Section title="Health">
        {statusError ? <Banner type="error">{statusError}</Banner> : null}
        <div>
          <Pill size="medium" pillStyle={HEALTH_STYLE[healthy]}>
            {HEALTH_LABEL[healthy]}
          </Pill>
        </div>
        <Button
          buttonStyle="secondary"
          size="medium"
          onClick={() => void refresh()}
          disabled={busy}
        >
          Refresh
        </Button>
        {status ? (
          <>
            <Field label="Last successful snapshot">
              {status.lastSuccessfulSnapshot
                ? `${formatTime(status.lastSuccessfulSnapshot.createdAt)} (${formatAge(status.lastSuccessfulSnapshot.ageSeconds)})`
                : "None committed yet."}
            </Field>
            <Field label="Last attempt">
              {status.lastAttempt
                ? `${status.lastAttempt.status} (started ${formatTime(status.lastAttempt.at)})`
                : "No attempt recorded."}
              {status.lastAttempt?.runUrl && (
                <>
                  {" "}
                  <a href={status.lastAttempt.runUrl} target="_blank" rel="noreferrer">
                    Run {status.lastAttempt.runId}
                  </a>
                </>
              )}
            </Field>
            {remoteExecution && (
              <Field label="GitHub Actions execution">
                <span>{remoteExecution.state}</span>
                {remoteExecution.runUrl && (
                  <>
                    {" "}
                    <a href={remoteExecution.runUrl} target="_blank" rel="noreferrer">
                      Run {remoteExecution.runId}
                    </a>
                  </>
                )}
                {remoteExecution.state === "unknown" && manage && (
                  <>
                    {" "}
                    <Button
                      buttonStyle="secondary"
                      size="small"
                      onClick={() => void refreshRemoteExecution()}
                    >
                      Check status
                    </Button>
                  </>
                )}
              </Field>
            )}
            <Field label="Next scheduled run">
              {status.nextRun ? formatTime(status.nextRun) : "Not reported by the scheduler."}
            </Field>
            <Field label="Active run">
              {status.activeRun === null
                ? "unknown"
                : status.activeRun
                  ? "A run holds the namespace lease."
                  : "No run holds the lease."}
            </Field>
            <Field label="Storage provider">{status.storage.provider}</Field>
            <Field label="Database engine">{status.storage.engine}</Field>
            <Field label="Usage">{formatBytes(status.usage.usedBytes)}</Field>
            <Field label="Storage budget">
              {status.usage.maxBytes === null
                ? "No budget configured."
                : formatBytes(status.usage.maxBytes)}
            </Field>
            <Field label="Reserved for uploads in progress">
              {formatBytes(status.usage.reservedBytes)}
            </Field>
            <Field label="Remaining capacity">
              {status.usage.remainingBytes === null
                ? "unavailable (no budget configured)"
                : formatBytes(status.usage.remainingBytes)}
            </Field>
            <Field label="Incomplete objects">
              {status.usage.incompleteObjects ?? "unavailable"}
            </Field>
            <Field label="Retention policy">
              {`Daily ${status.retention.policy.daily ?? "none"}, weekly ${status.retention.policy.weekly ?? "none"}, monthly ${status.retention.policy.monthly ?? "none"}`}
              {status.retention.retainedSnapshots === null
                ? ""
                : `. Retained snapshots: ${status.retention.retainedSnapshots}.`}
            </Field>
            <Field label="Scheduler">
              {`${status.scheduler.name}: ${status.scheduler.status}`}
              {status.scheduler.lastDispatchAt
                ? `, last dispatch ${formatTime(status.scheduler.lastDispatchAt)}`
                : ""}
            </Field>
            <Field label="Runner">
              {`${status.runner.executor} executor (${status.runner.executionMode}); ${status.runner.scheduleSource} owns recurring backups; ${status.runner.autoRunConfigured ? "Payload jobs.autoRun is configured" : "Payload jobs.autoRun is not configured"}.`}
            </Field>
            <Field label="Encryption">{status.encryption}</Field>
          </>
        ) : null}
      </Section>

      <Section title="Actions">
        <p style={{ marginBottom: "0.75rem" }}>
          <Button
            buttonStyle="primary"
            size="medium"
            onClick={() => void createBackup()}
            disabled={busy || !manage}
            aria-describedby={manage ? undefined : "backups-create-reason"}
          >
            Create backup
          </Button>
        </p>
        {manage ? null : (
          <p id="backups-create-reason" style={{ color: "var(--theme-elevation-600)" }}>
            Creating backups requires backup manage access.
          </p>
        )}
        <p>
          <Button
            buttonStyle="secondary"
            size="medium"
            onClick={() => void previewCleanup()}
            disabled={busy}
          >
            Preview cleanup
          </Button>
        </p>
        {cleanup ? (
          <div>
            <p>
              {`Retention would remove ${cleanup.remove.length} snapshot(s), reclaiming ${formatBytes(cleanup.bytesReclaimed)}.`}
            </p>
            <ul>
              {cleanup.remove.map((item) => (
                <li key={item.snapshotId}>
                  {`${item.snapshotId}: ${formatBytes(item.storedBytes)}, not kept by the retention policy.`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Section>

      <Section title="Snapshots">
        {snapshotError ? <Banner type="error">{snapshotError}</Banner> : null}
        {snapshots && snapshots.items.length === 0 ? <p>No committed snapshots.</p> : null}
        {snapshots && snapshots.items.length > 0 ? (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <caption style={{ textAlign: "left", marginBottom: "0.5rem" }}>
              {`${snapshots.totalDocs} committed snapshot(s), newest first`}
            </caption>
            <thead>
              <tr>
                {[
                  "Created",
                  "Size",
                  "Duration",
                  "Status",
                  "Verification",
                  "Retention",
                  "Pinned",
                  "Encryption",
                  "Actions",
                ].map((heading) => (
                  <th key={heading} scope="col" style={cellStyle}>
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {snapshots.items.map((row) => (
                <tr key={row.id}>
                  <td style={cellStyle}>
                    {formatTime(row.createdAt)}
                    <br />
                    <code>{row.id}</code>
                  </td>
                  <td style={cellStyle}>{formatBytes(row.sizeBytes)}</td>
                  <td style={cellStyle}>
                    {row.durationMs === null ? "not recorded" : `${row.durationMs} ms`}
                  </td>
                  <td style={cellStyle}>{row.status}</td>
                  <td style={cellStyle}>{row.verification}</td>
                  <td style={cellStyle}>
                    {row.retention.length === 0
                      ? "none"
                      : row.retention.map((reason) => RETENTION_LABEL[reason] ?? reason).join(", ")}
                  </td>
                  <td style={cellStyle}>{row.pinned ? "yes" : "no"}</td>
                  <td style={cellStyle}>{row.encryption}</td>
                  <td style={cellStyle}>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
                      <a href={`${api}/payload-backups/snapshots/${row.id}/download`} download>
                        Download {row.id}
                      </a>
                      <Button
                        buttonStyle="secondary"
                        size="small"
                        disabled={busy}
                        onClick={() => void verify(row.id)}
                      >
                        Verify
                      </Button>
                      <Button
                        buttonStyle="secondary"
                        size="small"
                        disabled={busy || !manage}
                        onClick={() => void setPinned(row.id, !row.pinned)}
                      >
                        {row.pinned ? "Unpin" : "Pin"}
                      </Button>
                      {manage ? (
                        <Button
                          buttonStyle="secondary"
                          size="small"
                          disabled={busy || row.deletion?.refusal != null}
                          aria-describedby={
                            row.deletion?.refusal ? `backups-delete-reason-${row.id}` : undefined
                          }
                          onClick={() => void requestDelete(row)}
                        >
                          Delete
                        </Button>
                      ) : null}
                    </div>
                    {row.deletion?.refusal ? (
                      <div
                        id={`backups-delete-reason-${row.id}`}
                        style={{ color: "var(--theme-elevation-600)", marginTop: "0.25rem" }}
                      >
                        {REFUSAL_TEXT[row.deletion.refusal] ?? row.deletion.refusal}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {snapshots && (trail.length > 0 || snapshots.nextCursor) ? (
          <div
            style={{ display: "flex", alignItems: "center", gap: "0.75rem", marginTop: "0.75rem" }}
          >
            <Button
              buttonStyle="secondary"
              size="medium"
              disabled={busy || loadedCursor !== cursor || trail.length === 0}
              onClick={() => setTrail(trail.slice(0, -1))}
            >
              Previous page
            </Button>
            <span>
              {`Page ${trail.length + 1} of ${Math.max(1, Math.ceil(snapshots.totalDocs / PAGE_SIZE))}`}
            </span>
            <Button
              buttonStyle="secondary"
              size="medium"
              disabled={busy || loadedCursor !== cursor || !snapshots.nextCursor}
              onClick={() => snapshots.nextCursor && setTrail([...trail, snapshots.nextCursor])}
            >
              Next page
            </Button>
          </div>
        ) : null}
      </Section>

      {target ? (
        <ConfirmationModal
          modalSlug={DELETE_MODAL}
          heading="Delete snapshot?"
          body={
            <>
              <p>This action is irreversible. The snapshot is removed from storage.</p>
              <ul>
                <li>{`Snapshot: ${target.id}`}</li>
                <li>{`Namespace: ${snapshots?.namespace ?? "unavailable"}`}</li>
                <li>{`Created: ${formatTime(target.createdAt)}`}</li>
                <li>{`Size: ${formatBytes(target.sizeBytes)}`}</li>
              </ul>
            </>
          }
          confirmLabel="Delete snapshot"
          confirmingLabel="Deleting snapshot..."
          onCancel={() => setTarget(null)}
          onConfirm={() =>
            act(
              "Delete",
              () => request("POST", `/payload-backups/snapshots/${target.id}/delete`),
              `Snapshot ${target.id} deleted.`,
            )
          }
        />
      ) : null}

      <NotificationSettings />
    </Gutter>
  );
};

/** Recipients, event toggles and a rate-limited test email. Reads and writes need manage access. */
const NotificationSettings = () => {
  const { request } = useApi();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [recipients, setRecipients] = useState("");
  const [events, setEvents] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = (await request("GET", "/globals/backup-settings")) as Settings;
      setSettings(data);
      setRecipients(data.recipients.map((row) => row.email).join("\n"));
      setEvents(data.events);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [request]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    try {
      const rows = recipients
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((email) => ({ email }));
      const eventValues = Object.fromEntries(
        NOTIFICATION_EVENTS.map((name: NotificationEvent) => [
          eventFieldName(name),
          events[eventFieldName(name)] === true,
        ]),
      );
      await request("POST", "/globals/backup-settings", { recipients: rows, events: eventValues });
      setNotice("Notification settings saved.");
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const sendTest = async () => {
    setNotice(null);
    try {
      const result = (await request("POST", "/payload-backups/test-email")) as {
        sent: boolean;
        reason?: string;
      };
      setNotice(
        result.sent
          ? "Test email sent."
          : result.reason === "rate-limited"
            ? "A test email was sent recently. Try again in 10 minutes."
            : "No recipients are configured.",
      );
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <Section title="Notifications">
      {error ? <Banner type="error">{error}</Banner> : null}
      {notice ? <Banner type="success">{notice}</Banner> : null}
      {settings ? (
        <form onSubmit={save} aria-describedby="backups-notifications-help">
          <p id="backups-notifications-help" style={{ color: "var(--theme-elevation-600)" }}>
            Each recipient gets an email for each enabled event.
          </p>
          <div style={{ marginBottom: "1rem" }}>
            <label htmlFor="backups-recipients">Recipients (one email per line)</label>
            <br />
            <textarea
              id="backups-recipients"
              value={recipients}
              onChange={(event) => setRecipients(event.target.value)}
              rows={4}
              style={{ width: "100%", maxWidth: "32rem" }}
            />
          </div>
          <fieldset style={{ border: "none", padding: 0, marginBottom: "1rem" }}>
            <legend style={{ marginBottom: "0.5rem" }}>Events</legend>
            {NOTIFICATION_EVENTS.map((name) => {
              const field = eventFieldName(name);
              return (
                <div key={name} style={{ marginBottom: "0.25rem" }}>
                  <input
                    id={`backups-event-${name}`}
                    type="checkbox"
                    checked={events[field] === true}
                    onChange={(event) => setEvents({ ...events, [field]: event.target.checked })}
                  />{" "}
                  <label htmlFor={`backups-event-${name}`}>{name}</label>
                </div>
              );
            })}
          </fieldset>
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <Button buttonStyle="primary" size="medium" type="submit">
              Save notification settings
            </Button>
            <Button buttonStyle="secondary" size="medium" onClick={() => void sendTest()}>
              Send test email
            </Button>
          </div>
        </form>
      ) : null}
    </Section>
  );
};

/** Navigation link for the Backups view. */
export const BackupsNavLink = () => {
  const { adminRoute } = useApi();
  return (
    <Link href={`${adminRoute}/backups`} className="nav__link">
      Backups
    </Link>
  );
};
