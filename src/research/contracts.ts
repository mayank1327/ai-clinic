export type DiagnosisFilter = { code: string };
export type MedicationFilter = { genericName: string };
export type ObservationFilter = {
  code: string;
  operator: "gt" | "gte" | "eq" | "lte" | "lt";
  value: number;
  unit: string;
};

type UntimedObservation = ObservationFilter & { timing?: never };

type UnanchoredQuery = {
  age?: never;
  diagnosis?: DiagnosisFilter;
  medication?: MedicationFilter & { event?: never };
  observation?: UntimedObservation;
} & (
  | { diagnosis: DiagnosisFilter }
  | { medication: MedicationFilter }
  | { observation: UntimedObservation }
);

type FirstStartQuery = {
  medication: MedicationFilter & { event: "first_start" };
  diagnosis?: DiagnosisFilter;
  age?: { min: number; at: "first_medication_start" };
  observation?: ObservationFilter & { timing?: "after_first_medication_start" };
};

export type ResearchCountRequest = UnanchoredQuery | FirstStartQuery;

export type ResearchErrorCode =
  | "invalid_request"
  | "prohibited_filter"
  | "unsupported_query"
  | "dataset_unavailable"
  | "internal_error";

export type ResearchCountResponse =
  | { status: "success"; count: number }
  | { status: "suppressed"; count?: never }
  | { status: "error"; code: ResearchErrorCode; count?: never };
