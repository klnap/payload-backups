/**
 * Admin component paths. Kept apart from the React components so the server-side plugin config can
 * import them without loading the Admin UI. Run `payload generate:importmap` after installing.
 */
export const BACKUPS_VIEW_KEY = "backups";
export const BACKUPS_VIEW = "@klnap/payload-backups/admin#BackupsView";
export const BACKUPS_NAV_LINK = "@klnap/payload-backups/admin#BackupsNavLink";
