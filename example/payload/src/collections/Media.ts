import type { CollectionConfig } from "payload";
import { resolve } from "node:path";

export const Media: CollectionConfig = {
  slug: "media",
  upload: { staticDir: resolve(process.cwd(), process.env.MEDIA_DIR ?? "data/media") },
  access: { read: () => true },
  admin: {
    useAsTitle: "filename",
    defaultColumns: ["filename", "mimeType", "filesize", "createdAt"],
  },
  fields: [
    { name: "caption", type: "text" },
    { name: "alt", type: "text", required: true },
  ],
};
