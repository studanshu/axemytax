import type { User } from "firebase/auth";

export type FieldRecord = {
  value: string | null;
  source: string;
  revision: number;
};
export type FieldRecords = Record<string, FieldRecord | undefined>;
export type FieldEdits = Record<string, string>;
export type Partner = { id: string; generation: number; fields: FieldRecords };
export type Draft = {
  id: string;
  status: string;
  revision: number;
  fields: FieldRecords;
  partners: Partner[];
};

export type PartnerEdit =
  | { id: string; op: "add" | "edit"; fields: FieldEdits }
  | { id: string; op: "remove" };
export type DraftEdits = { fields: FieldEdits; partners: PartnerEdit[] };

export class LlpApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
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
    throw new LlpApiError(response.status, result?.error ?? "service_unavailable");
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
        : { ...partner, fields: normalize(partner.fields) }),
    }),
  });
}

export type SlotType = "pan" | "masked-aadhaar" | "epic" | "passport";
export type SlotStatus = { sequence: number; status: string; jobId?: string; reason?: string };
export type PendingUpload = {
  id: string;
  sequence: number;
  file: File;
  mime: string;
  aadhaarMasked: boolean;
};
type Slot = { draftId: string; partnerId: string; type: SlotType };

function slotPath(slot: Slot) {
  return `${draftPath(slot.draftId)}/partners/${slot.partnerId}/documents/${slot.type}`;
}

function statusOnly({ sequence, status, jobId, reason }: SlotStatus): SlotStatus {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || typeof status !== "string") {
    throw new LlpApiError(502, "service_unavailable");
  }
  return { sequence, status, jobId, reason };
}

export async function getSlot(user: User, slot: Slot, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(20_000);
  return statusOnly(await request<SlotStatus>(user, slotPath(slot), {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }));
}

export async function uploadIdentity(user: User, slot: Slot, upload: PendingUpload) {
  if (slot.type === "masked-aadhaar" && !upload.aadhaarMasked) {
    throw new LlpApiError(400, "masked_aadhaar_required");
  }
  const receipt = statusOnly(await request<SlotStatus>(user, `${slotPath(slot)}/${upload.id}`, {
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
