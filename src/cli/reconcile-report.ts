import type { ReconcileCategory, ReconcileItem, ReconcilePlan } from "../core/reconcile.js";

/** Headings as the operator reads them. Order is the order of the report. */
const SECTIONS: { category: ReconcileCategory; heading: string }[] = [
  { category: "committed", heading: "Committed artifacts" },
  { category: "pending", heading: "Pending uploads" },
  { category: "ambiguous", heading: "Ambiguous uploads" },
  { category: "incompleteUploads", heading: "Incomplete multipart uploads" },
  { category: "aborted", heading: "Aborted" },
  { category: "orphans", heading: "Confirmed orphan artifacts" },
  { category: "reclaimable", heading: "Reclaimable reservations" },
  { category: "intervention", heading: "Reservations requiring operator intervention" },
];

const rowsOf = (plan: ReconcilePlan, category: ReconcileCategory): ReconcileItem[] =>
  plan.items.filter(
    (item) =>
      item.category === category &&
      // Orphans within the grace are not confirmed; they are reported on their own line below.
      !(category === "orphans" && !item.actionable),
  );

/** Text report for the plan. Intervention and unobservable items print their exact procedure. */
export const renderReconcile = (plan: ReconcilePlan, heading: string): string => {
  const lines: string[] = [heading, `Namespace: ${plan.namespace}`];
  const budget =
    plan.budgetBytes === undefined
      ? `no budget set (--max-bytes); occupied ${plan.occupiedBytes} bytes, reserved ${plan.reservedBytes} bytes`
      : `${plan.occupiedBytes + plan.reservedBytes} of ${plan.budgetBytes} bytes used (occupied ${plan.occupiedBytes}, reserved ${plan.reservedBytes})`;
  lines.push(`Storage: ${budget}`);
  if (plan.leaseHeld) lines.push("Namespace lease: held by a running backup");

  for (const { category, heading: title } of SECTIONS) {
    const rows = rowsOf(plan, category);
    const bytes = rows.reduce((sum, row) => sum + row.bytes, 0);
    if (category === "committed") {
      lines.push(`${title}: ${rows.length} (${bytes} bytes)`);
      continue;
    }
    if (category === "incompleteUploads" && !plan.uploadsObservable) {
      lines.push(`${title}: not observable on this adapter`);
      continue;
    }
    lines.push(`${title}: ${rows.length}`);
    for (const row of rows) {
      lines.push(`  ${row.id}  ${row.bytes} bytes  ${row.detail}`.trimEnd());
      if (row.procedure) lines.push(`    fix: ${row.procedure.split("\n").join("\n         ")}`);
    }
  }

  const within = plan.items.filter((item) => item.category === "orphans" && !item.actionable);
  if (within.length > 0) lines.push(`Orphans within the incomplete grace: ${within.length}`);
  if (plan.interruptedDeletes.length > 0) {
    lines.push(
      `Interrupted deletes, finished on apply: ${plan.interruptedDeletes.length} (${plan.interruptedDeletes.join(", ")})`,
    );
  }
  if (plan.refusal) lines.push(`Refused: ${plan.refusal}.`);
  return lines.join("\n");
};

/** The actions apply would take, by category, for the preview. */
export const describeActions = (plan: ReconcilePlan): string => {
  const count = (category: ReconcileCategory) =>
    plan.items.filter((item) => item.category === category && item.actionable).length;
  const parts = [
    `abort ${count("reclaimable")} reservation(s)`,
    `commit ${count("ambiguous")} verified artifact(s)`,
    `remove ${count("orphans")} confirmed orphan(s)`,
    `abort ${count("incompleteUploads")} upload(s)`,
    `finish ${plan.interruptedDeletes.length} interrupted delete(s)`,
  ];
  return `Would ${parts.join(", ")}.`;
};
