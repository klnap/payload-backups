import type { CollectionConfig } from "payload";
import { lexicalEditor } from "@payloadcms/richtext-lexical";

export const Entries: CollectionConfig = {
  slug: "entries",
  admin: { useAsTitle: "title", defaultColumns: ["title", "project", "author", "createdAt"] },
  versions: { drafts: true },
  fields: [
    { name: "title", type: "text", required: true },
    { name: "slug", type: "text", required: true, unique: true, index: true },
    { name: "project", type: "relationship", relationTo: "projects", required: true },
    { name: "author", type: "relationship", relationTo: "authors", required: true },
    { name: "publishedAt", type: "date" },
    { name: "body", type: "richText", editor: lexicalEditor() },
  ],
};
