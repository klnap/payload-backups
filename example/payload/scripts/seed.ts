import { getPayload } from "payload";
import config from "../src/payload.config.js";

const payload = await getPayload({ config });
const adminEmail = process.env.PLAYGROUND_ADMIN_EMAIL ?? "admin@example.local";
const users = await payload.find({
  collection: "users",
  where: { email: { equals: adminEmail } },
  limit: 1,
  overrideAccess: true,
});
if (users.docs.length === 0) {
  const password = process.env.PLAYGROUND_ADMIN_PASSWORD;
  if (!password)
    throw new Error(
      "PLAYGROUND_ADMIN_PASSWORD is missing; run bun run dev to generate local credentials.",
    );
  await payload.create({
    collection: "users",
    data: { email: adminEmail, password, role: "admin" },
    overrideAccess: true,
  });
}

const ensure = async <T extends "authors" | "projects" | "entries">(
  collection: T,
  slug: string,
  data: Record<string, unknown>,
) => {
  const found = await payload.find({
    collection,
    where: { slug: { equals: slug } },
    limit: 1,
    overrideAccess: true,
  });
  if (found.docs[0]) return found.docs[0].id;
  const created = await payload.create({
    collection,
    data: { ...data, slug } as never,
    overrideAccess: true,
  });
  return created.id;
};
const author = await ensure("authors", "mara-ellis", {
  name: "Mara Ellis",
  email: "mara@example.local",
  bio: "Maintains the field notes and keeps project records tidy.",
});
const secondAuthor = await ensure("authors", "jonah-reed", {
  name: "Jonah Reed",
  email: "jonah@example.local",
  bio: "Writes about restoring small, well-documented systems.",
});
const project = await ensure("projects", "field-notes", {
  title: "Field Notes Archive",
  summary: "A small research collection with linked entries and milestones.",
  projectState: "active",
  owner: author,
  milestones: [
    { title: "Collect references", done: true },
    { title: "Review backup procedure", done: false },
  ],
});
const secondProject = await ensure("projects", "recovery-workshop", {
  title: "Recovery Workshop",
  summary: "Synthetic project records for safe backup experiments.",
  projectState: "active",
  owner: secondAuthor,
  milestones: [{ title: "Create a snapshot", done: false }],
});
await ensure("entries", "backup-basics", {
  title: "A dependable local snapshot",
  project,
  author,
  publishedAt: "2026-01-15T12:00:00.000Z",
});
await ensure("entries", "restore-checklist", {
  title: "Restore into an isolated database",
  project: secondProject,
  author: secondAuthor,
  publishedAt: "2026-02-02T12:00:00.000Z",
});
console.info(
  "[payload-backups] synthetic admin, authors, projects and entries are ready; existing records were left intact",
);
await payload.destroy();
process.exit(0);
