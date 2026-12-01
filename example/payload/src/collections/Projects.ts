import type { CollectionConfig } from "payload";

export const Projects: CollectionConfig = {
  slug: "projects",
  admin: { useAsTitle: "title", defaultColumns: ["title", "projectState", "owner", "updatedAt"] },
  versions: { drafts: true },
  fields: [
    { name: "title", type: "text", required: true },
    { name: "slug", type: "text", required: true, unique: true, index: true },
    { name: "summary", type: "textarea" },
    {
      name: "projectState",
      type: "select",
      defaultValue: "active",
      options: ["active", "paused", "complete"],
    },
    { name: "owner", type: "relationship", relationTo: "authors", required: true },
    { name: "cover", type: "relationship", relationTo: "media" },
    {
      name: "milestones",
      type: "array",
      fields: [
        { name: "title", type: "text", required: true },
        { name: "done", type: "checkbox", defaultValue: false },
        { name: "dueDate", type: "date" },
      ],
    },
  ],
};
