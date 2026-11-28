import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { Endpoint, PayloadRequest } from "payload";
import { SnapshotError } from "../core/snapshots.js";
import { sendTestEmail } from "../notifications/send.js";
import {
  deleteBackup,
  openBackupArtifact,
  optionsOf,
  previewCleanup,
  queueBackup,
  setBackupPinned,
  verifyBackup,
} from "../plugin/operations.js";
import { backupStatus, snapshotPage } from "./status.js";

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
      if (
        error instanceof SnapshotError &&
        (error.code === "not-committed" ||
          error.code === "pinned" ||
          error.code === "retention-floor")
      ) {
        return json({ error: error.code }, 409);
      }
      throw error;
    }
  };
};

const snapshotId = (req: PayloadRequest): string => String(req.routeParams?.id ?? "");

const pageOf = (req: PayloadRequest, name: string, fallback: number, max: number): number => {
  const value = Number(req.searchParams.get(name) ?? fallback);
  return Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback;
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
    handler: async (req) =>
      json(await snapshotPage(req, pageOf(req, "page", 1, 10_000), pageOf(req, "limit", 10, 50))),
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
        },
      });
    }),
  },
  {
    path: "/payload-backups/snapshots/:id/verify",
    method: "post",
    handler: withSnapshotErrors(async (req) => {
      const manifest = await verifyBackup(req.payload, { req, id: snapshotId(req) });
      return json({ verified: true, snapshotId: manifest.snapshotId });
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
    path: "/payload-backups/test-email",
    method: "post",
    handler: async (req) => {
      const options = optionsOf(req.payload);
      const result = await sendTestEmail(req.payload, {
        req,
        namespace: options.namespace,
        manage: options.access.manage ?? (() => false),
      });
      return json(result);
    },
  },
];
