import type { CollectionConfig } from "payload";

export const Authors: CollectionConfig = {
  slug: "authors",
  admin: { useAsTitle: "name", defaultColumns: ["name", "email", "createdAt"] },
  access: { read: () => true },
  fields: [
    { name: "name", type: "text", required: true },
    { name: "slug", type: "text", required: true, unique: true, index: true },
    { name: "email", type: "email", required: true, unique: true },
    { name: "bio", type: "textarea" },
  ],
};
