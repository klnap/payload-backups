import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig, type Config, type Plugin } from "payload";

/**
 * Minimal initialized Payload application for integration tests. It runs without Next.js and
 * without an Admin import map. The collections cover auth, drafts with versions, relationships,
 * localization, arrays, blocks, a global, and a collection contributed by a plugin.
 */
export const TEST_SECRET = "payload-backups-test-secret-do-not-use-in-production";

/** A plugin that contributes a collection, to exercise plugin-managed schema. */
const notesPlugin: Plugin = (config: Config): Config => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    {
      slug: "notes",
      fields: [{ name: "body", type: "text", required: true }],
    },
  ],
});

export const buildTestConfig = (args: {
  connectionString: string;
  plugins?: Plugin[];
  push?: boolean;
}) =>
  buildConfig({
    secret: TEST_SECRET,
    telemetry: false,
    db: postgresAdapter({
      pool: { connectionString: args.connectionString },
      push: args.push ?? true,
    }),
    localization: {
      locales: [
        { code: "en", label: "English" },
        { code: "pl", label: "Polish" },
      ],
      defaultLocale: "en",
    },
    collections: [
      {
        slug: "users",
        auth: true,
        access: { read: () => true },
        fields: [{ name: "roles", type: "json", defaultValue: [] }],
      },
      {
        slug: "authors",
        fields: [{ name: "name", type: "text", required: true }],
      },
      {
        slug: "posts",
        versions: { drafts: true },
        fields: [
          { name: "title", type: "text", required: true },
          { name: "summary", type: "text", localized: true },
          { name: "author", type: "relationship", relationTo: "authors" },
          {
            name: "tags",
            type: "array",
            fields: [{ name: "label", type: "text", required: true }],
          },
          {
            name: "content",
            type: "blocks",
            blocks: [
              {
                slug: "quote",
                fields: [{ name: "text", type: "text", localized: true }],
              },
              {
                slug: "image",
                fields: [{ name: "alt", type: "text" }],
              },
            ],
          },
        ],
      },
    ],
    globals: [
      {
        slug: "site-settings",
        fields: [{ name: "siteName", type: "text", localized: true }],
      },
    ],
    plugins: [notesPlugin, ...(args.plugins ?? [])],
    typescript: { autoGenerate: false },
  });
