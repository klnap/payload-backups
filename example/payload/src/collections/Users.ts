import type { CollectionConfig } from "payload";

export const Users: CollectionConfig = {
  slug: "users",
  auth: true,
  access: {
    read: ({ req }) => Boolean(req.user),
    create: ({ req }) => (req.user as { role?: string } | null)?.role === "admin",
    update: ({ req }) => (req.user as { role?: string } | null)?.role === "admin",
    delete: ({ req }) => (req.user as { role?: string } | null)?.role === "admin",
  },
  admin: { useAsTitle: "email", defaultColumns: ["email", "role", "createdAt"] },
  fields: [
    {
      name: "role",
      type: "select",
      required: true,
      defaultValue: "editor",
      options: ["admin", "editor"],
    },
  ],
};
