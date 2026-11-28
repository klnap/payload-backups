// Separate process that commits two-row transactions until the stop file appears. Used by
// tests/db-sqlite.test.ts to dump while another connection writes.
import { access } from "node:fs/promises";
import { createClient } from "@libsql/client";

const [dbPath = "", stopPath = ""] = process.argv.slice(2);
const client = createClient({ url: `file:${dbPath}` });
const stopped = () =>
  access(stopPath).then(
    () => true,
    () => false,
  );

let batch = 0;
while (!(await stopped())) {
  batch += 1;
  await client.batch(
    [
      { sql: "insert into events(batch) values (?)", args: [batch] },
      { sql: "insert into events(batch) values (?)", args: [batch] },
    ],
    "write",
  );
}
client.close();
