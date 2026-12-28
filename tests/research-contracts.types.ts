// Compile-time checks run with npm run typecheck. No server or database required.
import type { ResearchCountRequest, ResearchCountResponse } from "../src/research/contracts";

const lab = { code: "8480-6", operator: "gte", value: 120, unit: "mm[Hg]" } as const;
const timedLab = { ...lab, timing: "after_first_medication_start" } as const;
const age = { min: 18, at: "first_medication_start" } as const;

[
  { diagnosis: { code: "44054006" } },
  { medication: { genericName: "lisinopril" } },
  { observation: lab },
  { medication: { genericName: "lisinopril" }, observation: lab },
  { medication: { genericName: "lisinopril", event: "first_start" }, observation: timedLab },
  {
    diagnosis: { code: "44054006" },
    medication: { genericName: "metformin", event: "first_start" },
    age,
    observation: { code: "4548-4", operator: "gt", value: 5.7, unit: "%", timing: "after_first_medication_start" },
  },
] satisfies ResearchCountRequest[];

// @ts-expect-error At least one clinical filter is required.
({} satisfies ResearchCountRequest);
// @ts-expect-error A medication without a first-start event cannot anchor age.
({ medication: { genericName: "lisinopril" }, age } satisfies ResearchCountRequest);
// @ts-expect-error A timed observation requires a first medication start.
({ observation: timedLab } satisfies ResearchCountRequest);
// @ts-expect-error No individual patient selection.
({ observation: lab, patientId: "private" } satisfies ResearchCountRequest);
// @ts-expect-error No arbitrary expressions.
({ observation: lab, sql: "expression" } satisfies ResearchCountRequest);
// @ts-expect-error Suppression must omit the number.
({ status: "suppressed", count: 2 } satisfies ResearchCountResponse);
// @ts-expect-error Errors cannot carry a fallback count.
({ status: "error", code: "internal_error", count: 0 } satisfies ResearchCountResponse);
// @ts-expect-error Only allowlisted numeric comparison operators are supported.
({ observation: { ...lab, operator: "like" } } satisfies ResearchCountRequest);
// @ts-expect-error A numeric comparison requires a unit.
({ observation: { code: "4548-4", operator: "gt", value: 5.7 } } satisfies ResearchCountRequest);
