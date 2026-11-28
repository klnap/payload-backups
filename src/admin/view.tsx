import { DefaultTemplate } from "@payloadcms/next/templates";
import type { AdminViewServerProps } from "payload";
import { BackupsClient } from "./client.js";

export { BackupsNavLink } from "./client.js";

/** Server entry for the Backups Admin view. It renders inside Payload's native admin template. */
export const BackupsView = (props: AdminViewServerProps) => (
  <DefaultTemplate {...props} visibleEntities={props.initPageResult.visibleEntities}>
    <BackupsClient />
  </DefaultTemplate>
);
