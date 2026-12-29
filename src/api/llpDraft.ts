import type { User } from "firebase/auth";

export type FieldRecord = {
  value: string | null;
  source: string;
  revision: number;
  provenance?: { type?: SlotType; jobId?: string } | null;
};
export type FieldRecords = Record<string, FieldRecord | undefined>;
export type FieldEdits = Record<string, string>;
export type Partner = { id: string; generation: number; fields: FieldRecords };
export type Draft = {
  id: string;
  status: string;
  submittedAt?: string;
  revision: number;
  fields: FieldRecords;
  partners: Partner[];
};

export type IdentityChoice = { type: SlotType; jobId: string; sequence: number; value: string };
export type IdentityChoices = Record<string, IdentityChoice>;
export type PartnerEdit =
  | { id: string; op: "add"; fields: FieldEdits }
  | { id: string; op: "edit"; fields: FieldEdits; identityAcceptances?: IdentityChoices }
  | { id: string; op: "remove" };
export type DraftEdits = { fields: FieldEdits; partners: PartnerEdit[] };
type SubmissionReceipt = { status: "submitted"; revision: number; submittedAt: string };
export type SubmissionProblems = {
  missingFields: string[];
  incompletePartners: { id: string; missingFields: string[] }[];
  needsDesignatedPartners: boolean;
};

export class LlpApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly submissionProblems?: SubmissionProblems;

  constructor(status: number, code: string, submissionProblems?: SubmissionProblems) {
    super(code);
    this.status = status;
    this.code = code;
    this.submissionProblems = submissionProblems;
  }
}

async function request<T>(user: User, path: string, options: NonNullable<Parameters<typeof fetch>[1]> = {}): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Authorization", `Bearer ${await user.getIdToken()}`);

  const response = await fetch(`/api${path}`, {
    ...options,
    headers,
    cache: "no-store",
    redirect: "error",
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || typeof result !== "object" || Array.isArray(result)) {
    const problems = result?.error === "submission_incomplete" &&
      Array.isArray(result.missingFields) && Array.isArray(result.incompletePartners)
      ? result as SubmissionProblems : undefined;
    throw new LlpApiError(response.status, result?.error ?? "service_unavailable", problems);
  }
  return result as T;
}

function draftPath(id: string) {
  return `/applications/${id}`;
}

export const draftIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const createDraft = (user: User, id: string) =>
  request<{ id: string }>(user, draftPath(id), { method: "PUT" });

export async function getDraft(user: User, id: string) {
  const draft = await request<Draft>(user, draftPath(id));
  if (draft.id !== id || !Number.isSafeInteger(draft.revision) || draft.revision < 0 ||
      typeof draft.status !== "string" || !draft.fields || !Array.isArray(draft.partners)) {
    throw new LlpApiError(502, "service_unavailable");
  }
  return draft;
}

export async function submitDraft(user: User, draft: Draft) {
  const receipt = await request<SubmissionReceipt>(user, `${draftPath(draft.id)}/submission`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision: draft.revision }),
  });
  if (receipt.status !== "submitted" || receipt.revision !== draft.revision + 1 ||
      typeof receipt.submittedAt !== "string" || !Number.isFinite(Date.parse(receipt.submittedAt))) {
    throw new LlpApiError(502, "service_unavailable");
  }
  return receipt;
}

export function saveDraft(user: User, draft: Draft, edits: DraftEdits) {
  const normalize = (fields: FieldEdits) => Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, value.trim() || null])
  );
  return request<{ revision: number }>(user, draftPath(draft.id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      revision: draft.revision,
      fields: normalize(edits.fields),
      partners: edits.partners.map((partner) => partner.op === "remove"
        ? partner
        : {
          id: partner.id,
          op: partner.op,
          fields: normalize(partner.op === "edit" && partner.identityAcceptances
            ? Object.fromEntries(Object.entries(partner.fields)
              .filter(([key]) => !Object.hasOwn(partner.identityAcceptances!, key)))
            : partner.fields),
          ...(partner.op === "edit" && partner.identityAcceptances && {
            identityAcceptances: Object.fromEntries(
              Object.entries(partner.identityAcceptances).map(([key, { type, jobId, sequence }]) => [
                key, { type, jobId, sequence },
              ])
            ),
          }),
        }),
    }),
  });
}

export type SlotType = "pan" | "masked-aadhaar" | "epic" | "passport";
const reviewKeys = ["name", "fatherName", "dateOfBirth", "panNumber"] as const;
type ReviewKey = typeof reviewKeys[number];
export type SlotStatus = {
  sequence: number;
  status: string;
  jobId?: string;
  reason?: string;
  applicationRevision?: number;
  suggestions?: { key: ReviewKey; value: string; decision: string; page?: number }[];
};
type SlotResponse = SlotStatus & {
  candidates?: Partial<Record<ReviewKey, { value?: unknown; reference?: { page?: number } }>>;
  decisions?: Partial<Record<ReviewKey, { status?: string }>>;
};
export type PendingUpload = {
  id: string;
  sequence: number;
  file: File;
  mime: string;
  aadhaarMasked: boolean;
};
type Slot = { draftId: string; partnerId: string; type: SlotType };

export const llpSlotQueryKey = (uid: string, { draftId, partnerId, type }: Slot) =>
  ["llp-slot", uid, draftId, partnerId, type] as const;

function slotPath(slot: Slot) {
  return `${draftPath(slot.draftId)}/partners/${slot.partnerId}/documents/${slot.type}`;
}

function projectSlotStatus({ sequence, status, jobId, reason, applicationRevision, candidates, decisions }: SlotResponse): SlotStatus {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || typeof status !== "string") {
    throw new LlpApiError(502, "service_unavailable");
  }
  const suggestions = status === "review" && jobId && draftIdPattern.test(jobId)
    ? reviewKeys.flatMap((key) => {
      const value = candidates?.[key]?.value;
      const decision = decisions?.[key]?.status;
      const page = candidates?.[key]?.reference?.page;
      return typeof value === "string" && value.length > 0 && value.length <= 200 && typeof decision === "string"
        ? [{ key, value, decision, page: page === 1 || page === 2 ? page : undefined }]
        : [];
    })
    : undefined;
  return {
    sequence, status, jobId, reason,
    applicationRevision: Number.isSafeInteger(applicationRevision) ? applicationRevision : undefined,
    ...(suggestions && { suggestions }),
  };
}

export async function getSlot(user: User, slot: Slot, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(20_000);
  return projectSlotStatus(await request<SlotResponse>(user, slotPath(slot), {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }));
}

export async function uploadIdentity(user: User, slot: Slot, upload: PendingUpload) {
  if (slot.type === "masked-aadhaar" && !upload.aadhaarMasked) {
    throw new LlpApiError(400, "masked_aadhaar_required");
  }
  const receipt = projectSlotStatus(await request<SlotResponse>(user, `${slotPath(slot)}/${upload.id}`, {
    method: "PUT",
    headers: {
      "Content-Type": upload.mime,
      "If-Match": `"${upload.sequence}"`,
      ...(slot.type === "masked-aadhaar" && { "X-Aadhaar-Masked": "true" }),
    },
    body: upload.file,
  }));
  if (receipt.jobId !== upload.id || receipt.sequence !== upload.sequence + 1) {
    throw new LlpApiError(502, "service_unavailable");
  }
  return receipt;
}
