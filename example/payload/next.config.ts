import { withPayload } from "@payloadcms/next/withPayload";
import type { NextConfig } from "next";
import { resolve } from "node:path";

const config: NextConfig = {
  turbopack: { root: resolve(process.cwd(), "../..") },
};

export default withPayload(config);
