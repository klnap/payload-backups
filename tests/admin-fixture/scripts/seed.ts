import { getPayload } from "payload";
import config from "../src/payload.config.js";

/** Creates the admin and editor users through the Local API. Passwords are fixture-only. */
const payload = await getPayload({ config });
const users = [
  { email: "admin@fixture.test", password: "fixture-admin-password-1", roles: ["admin"] },
  { email: "editor@fixture.test", password: "fixture-editor-password-1", roles: ["editor"] },
];
for (const user of users) {
  const existing = await payload.find({
    collection: "users",
    where: { email: { equals: user.email } },
    limit: 1,
    overrideAccess: true,
  });
  if (existing.docs.length === 0) {
    await payload.create({ collection: "users", data: user, overrideAccess: true });
  }
}
console.log(JSON.stringify({ seeded: users.map((user) => user.email) }));
await payload.destroy();
