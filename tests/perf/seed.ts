import { getPayload } from "payload";
import { buildTestConfig } from "../payload/app/config.js";

// Opt-in seeding for the performance workload. Usage (from the repository root):
//   PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres bun tests/perf/seed.ts <label> <targetMB>
// Creates database e_perf_<label>, the Payload schema, a few documents, then fills a bulk table until
// pg_database_size reaches the target. Payload's own tables stay small; the bulk table sets the size.
const [label, targetArg] = process.argv.slice(2);
const adminUrl = process.env.PERF_ADMIN_URL;
if (!label || !targetArg || !adminUrl)
  throw new Error("usage: seed.ts <label> <targetMB> (PERF_ADMIN_URL)");
if (!/^[a-z0-9]+$/.test(label)) throw new Error("label must be lowercase alphanumeric");
const targetBytes = Number(targetArg) * 1024 * 1024;
const database = `e_perf_${label}`;
const databaseUrl = new URL(adminUrl);
databaseUrl.pathname = `/${database}`;

const admin = new Bun.SQL(adminUrl);
await admin.unsafe(`drop database if exists ${database} with (force)`);
await admin.unsafe(`create database ${database}`);
await admin.close();

const payload = await getPayload({
  config: buildTestConfig({ connectionString: databaseUrl.toString(), push: true }),
});
for (let i = 0; i < 20; i += 1) {
  const author = await payload.create({
    collection: "authors",
    data: { name: `author ${i}` },
    overrideAccess: true,
  });
  await payload.create({
    collection: "posts",
    data: { title: `post ${i}`, author: author.id },
    overrideAccess: true,
  });
}
await payload.destroy();

const sql = new Bun.SQL(databaseUrl.toString());
await sql.unsafe("create table perf_bulk (id bigserial primary key, payload text not null)");
const sizeOf = async () =>
  Number((await sql`select pg_database_size(current_database()) as size`)[0].size);
// Rows resemble structured application records with varied status/category fields and a roughly 1 KiB
// high-entropy body. This avoids the unrealistically compressible repeated-string payload used by the
// earlier historical measurements. The last chunk is sized to the remaining gap, so the target is close.
let rowOffset = 0;
for (let size = await sizeOf(); size < targetBytes; size = await sizeOf()) {
  const rows = Math.max(1, Math.min(5000, Math.ceil((targetBytes - size) / 1100)));
  await sql`insert into perf_bulk (payload)
    select jsonb_build_object(
      'kind', case when i % 3 = 0 then 'article' when i % 3 = 1 then 'page' else 'asset' end,
      'status', case when i % 5 = 0 then 'draft' else 'published' end,
      'locale', case when i % 2 = 0 then 'en' else 'fr' end,
      'labels', array['payload', 'postgres', case when i % 2 = 0 then 'content' else 'media' end],
      'body', (select string_agg(md5((records.i + ${rowOffset})::text || chunks.n::text || 'perf-seed-v3'), '')
        from generate_series(1, 32) as chunks(n))
    )::text from generate_series(1, ${rows}) as records(i)`;
  rowOffset += rows;
}
await sql.unsafe("analyze");
console.log(
  JSON.stringify({
    database,
    bytes: await sizeOf(),
    rows: Number((await sql`select count(*) as n from perf_bulk`)[0].n),
  }),
);
await sql.close();
