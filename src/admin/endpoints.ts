import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { Endpoint, PayloadRequest } from "payload";
import { SnapshotError } from "../core/snapshots.js";
import { sendTestEmail } from "../notifications/send.js";
import {
  BackupVerificationUnavailableError,
  backupExecutionStatus,
  checkBackupDeletion,
  deleteBackup,
  openBackupArtifact,
  optionsOf,
  previewCleanup,
  queueBackup,
  setBackupPinned,
  verifyBackup,
} from "../plugin/operations.js";
import { backupStatus, decodeCursor, snapshotPage } from "./status.js";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Maps an unknown snapshot to 404 and a refused delete to 409. Other errors keep Payload's default handling. */
const withSnapshotErrors = (
  handler: (req: PayloadRequest) => Promise<Response>,
): ((req: PayloadRequest) => Promise<Response>) => {
  return async (req) => {
    try {
      return await handler(req);
    } catch (error) {
      if (
        error instanceof SnapshotError &&
        (error.code === "not-found" || error.code === "invalid-snapshot-id")
      ) {
        return json({ error: "not-found" }, 404);
      }
      if (error instanceof SnapshotError && error.code === "delete-incomplete") {
        // The message names the snapshot and every leftover object key, so an operator can finish it.
        return json({ error: error.message }, 500);
      }
      if (
        error instanceof SnapshotError &&
        (error.code === "not-committed" ||
          error.code === "pinned" ||
          error.code === "retention-floor" ||
          error.code === "restore-in-progress" ||
          error.code === "database-engine-mismatch")
      ) {
        return json({ error: error.code }, 409);
      }
      if (error instanceof BackupVerificationUnavailableError) {
        return json({ error: error.message }, 409);
      }
      throw error;
    }
  };
};

const snapshotId = (req: PayloadRequest): string => String(req.routeParams?.id ?? "");

const limitOf = (req: PayloadRequest): number => {
  const value = Number(req.searchParams.get("limit") ?? 10);
  return Number.isInteger(value) && value >= 1 ? Math.min(value, 50) : 10;
};

/**
 * Server endpoints behind the Admin view. Every handler checks its access function before reading
 * or changing anything. The Admin view only hides controls; it grants nothing.
 */
export const backupEndpoints = (): Endpoint[] => [
  {
    path: "/payload-backups/status",
    method: "get",
    handler: async (req) => json(await backupStatus(req)),
  },
  {
    path: "/payload-backups/snapshots",
    method: "get",
    handler: async (req) => {
      const raw = req.searchParams.get("cursor");
      const cursor = raw === null ? null : decodeCursor(raw);
      if (raw !== null && cursor === null) return json({ error: "invalid-cursor" }, 400);
      return json(await snapshotPage(req, cursor, limitOf(req)));
    },
  },
  {
    path: "/payload-backups/snapshots/:id/download",
    method: "get",
    handler: withSnapshotErrors(async (req) => {
      const artifact = await openBackupArtifact(req.payload, { req, id: snapshotId(req) });
      const input = createReadStream(artifact.file);
      input.on("close", () => void artifact.cleanup());
      return new Response(Readable.toWeb(input) as unknown as ReadableStream, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(artifact.size),
          "content-disposition": `attachment; filename="${snapshotId(req)}.dump"`,
          "cache-control": "private, no-store",
        },
      });
    }),
  },
  {
    path: "/payload-backups/snapshots/:id/verify",
    method: "post",
    handler: withSnapshotErrors(async (req) => {
      const manifest = await verifyBackup(req.payload, { req, id: snapshotId(req) });
      return json({
        verified: true,
        snapshotId: manifest.snapshotId,
        verificationLevel: "integrity-verified",
      });
    }),
  },
  {
    path: "/payload-backups/snapshots/:id/delete",
    method: "post",
    handler: withSnapshotErrors(async (req) => {
      await deleteBackup(req.payload, { req, id: snapshotId(req) });
      return json({ deleted: snapshotId(req) });
    }),
  },
  {
    path: "/payload-backups/snapshots/:id/delete-check",
    method: "get",
    handler: withSnapshotErrors(async (req) => {
      await checkBackupDeletion(req.payload, { req, id: snapshotId(req) });
      return json({ deletable: true });
    }),
  },
  {
    path: "/payload-backups/snapshots/:id/pin",
    method: "post",
    handler: withSnapshotErrors(async (req) => {
      await setBackupPinned(req.payload, { req, id: snapshotId(req), pinned: true });
      return json({ pinned: true });
    }),
  },
  {
    path: "/payload-backups/snapshots/:id/unpin",
    method: "post",
    handler: withSnapshotErrors(async (req) => {
      await setBackupPinned(req.payload, { req, id: snapshotId(req), pinned: false });
      return json({ pinned: false });
    }),
  },
  {
    path: "/payload-backups/cleanup-preview",
    method: "get",
    handler: async (req) => json(await previewCleanup(req.payload, { req })),
  },
  {
    path: "/payload-backups/create",
    method: "post",
    handler: async (req) => json(await queueBackup(req.payload, { req }), 202),
  },
  {
    path: "/payload-backups/executions/:requestId",
    method: "get",
    handler: async (req) => {
      try {
        return json(
          await backupExecutionStatus(req.payload, {
            req,
            requestId: String(req.routeParams?.requestId ?? ""),
          }),
        );
      } catch (error) {
        if (error instanceof Error && error.message === "Execution request was not found.") {
          return json({ error: "not-found" }, 404);
        }
        if (error instanceof Error && error.message === "Invalid execution request identifier.") {
          return json({ error: "invalid-request-id" }, 400);
        }
        throw error;
      }
    },
  },
  {
    path: "/payload-backups/test-email",
    method: "post",
    handler: async (req) => {
      const options = optionsOf(req.payload);
      const result = await sendTestEmail(req.payload, {
        req,
        namespace: options.storage.namespace,
        manage: options.access.manage ?? (() => false),
      });
      return json(result);
    },
  },
];
