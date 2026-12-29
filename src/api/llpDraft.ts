import type { User } from "firebase/auth";

export type FieldRecord = {
  value: string | null;
  source: string;
  revision: number;
  provenance?: { type?: SlotType; jobId?: string } | null;
};
export type FieldRecords = Record<string, FieldRecord | undefined>;
export type FieldEdits = Record<string, string>;
/**
 * Partner-level identity-processing status, as discussed for the
 * backend (processing / partial / complete / conflicts-pending). The
 * backend does not send it yet (axemytax-api PR #10 has no such field),
 * so this is tolerant consumption: when a draft partner carries a
 * known `processingStatus` it is rendered on the partner card/review;
 * absent, unknown, or malformed values are dropped and the draft loads
 * exactly as today. If the backend adopts a different field name or
 * shape, only this projection changes.
 */
export type PartnerProcessingStatus =
  "processing" | "partial" | "complete" | "conflicts-pending";
export const partnerProcessingStatuses = new Set<string>([
  "processing", "partial", "complete", "conflicts-pending",
]);
export type Partner = {
  id: string;
  generation: number;
  fields: FieldRecords;
  processingStatus?: PartnerProcessingStatus;
};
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
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, submissionProblems?: SubmissionProblems,
    retryAfterSeconds?: number) {
    super(code);
    this.status = status;
    this.code = code;
    this.submissionProblems = submissionProblems;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 401/403 mean the session no longer authorizes this account: re-sign-in, not retry (M4). */
export const isAuthError = (failure: unknown): boolean =>
  failure instanceof LlpApiError && (failure.status === 401 || failure.status === 403);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

/** Strict projection of submission problems; malformed payloads yield undefined (M3). */
export function projectSubmissionProblems(result: unknown): SubmissionProblems | undefined {
  if (!isRecord(result) || !Array.isArray(result.missingFields) ||
      !Array.isArray(result.incompletePartners) ||
      result.missingFields.length > 100 || result.incompletePartners.length > 100 ||
      !result.missingFields.every((key) => boundedString(key, 64))) return undefined;
  const incompletePartners: SubmissionProblems["incompletePartners"] = [];
  for (const entry of result.incompletePartners) {
    if (!isRecord(entry) || !boundedString(entry.id, 64) || !Array.isArray(entry.missingFields) ||
        entry.missingFields.length > 100 ||
        !entry.missingFields.every((key) => boundedString(key, 64))) return undefined;
    incompletePartners.push({ id: entry.id, missingFields: [...entry.missingFields] });
  }
  return {
    missingFields: [...result.missingFields],
    incompletePartners,
    needsDesignatedPartners: result.needsDesignatedPartners === true,
  };
}

function retryAfterSeconds(response: Response): number | undefined {
  const header = response.headers.get("Retry-After");
  if (!header) return undefined;
  const seconds = Number(header);
  const value = Number.isFinite(seconds) ? seconds : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(value) && value > 0 ? Math.min(Math.ceil(value), 3600) : undefined;
}

async function request<T>(user: User, path: string, options: NonNullable<Parameters<typeof fetch>[1]> = {}): Promise<T> {
  const headers = new Headers(options.headers);
  let token: string;
  try {
    token = await user.getIdToken();
  } catch {
    // A revoked/expired session fails here before any request is sent (M4).
    throw new LlpApiError(401, "session_expired");
  }
  headers.set("Authorization", `Bearer ${token}`);

  const response = await fetch(`/api${path}`, {
    ...options,
    headers,
    cache: "no-store",
    redirect: "error",
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || typeof result !== "object" || Array.isArray(result)) {
    const problems = result?.error === "submission_incomplete"
      ? projectSubmissionProblems(result) : undefined;
    throw new LlpApiError(
      response.status,
      typeof result?.error === "string" ? result.error : "service_unavailable",
      problems,
      retryAfterSeconds(response),
    );
  }
  return result as T;
}

function draftPath(id: string) {
  return `/applications/${id}`;
}

export const draftIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const createDraft = (user: User, id: string) =>
  request<{ id: string }>(user, draftPath(id), { method: "PUT" });

export type DraftSummary = {
  id: string;
  type?: string;
  status?: string;
  revision?: number;
  createdAt?: string;
  updatedAt?: string;
  submittedAt?: string;
};
export type DraftListPage = { applications: DraftSummary[]; nextCursor?: string };

function projectTimestamp(value: unknown): string | undefined {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  return undefined;
}

/**
 * Bounded projection of the saved-drafts list. Contract (axemytax-api
 * PR #10): GET /api/applications?limit=&cursor= with a bearer token
 * returns 200 { applications: [{ id, type: "llp-incorporation",
 * status: "draft" | "submitted", revision, createdAt, updatedAt }],
 * nextCursor: opaque string | null }, scoped to the signed-in account;
 * 400 { error: "invalid_pagination" }, 404 when unauthenticated. The
 * server orders by createdAt descending (not updatedAt, for legacy
 * safety) — the client preserves that order and displays updatedAt. A
 * page may be short (revoked entries filtered server-side), so a short
 * page is not the end: follow nextCursor until it is null. Unknown keys
 * are dropped and timestamps may be ISO strings or epoch milliseconds;
 * a malformed page fails closed as service_unavailable (M3) instead of
 * rendering a partial list that looks complete.
 */
export function projectDraftList(result: unknown): DraftListPage {
  const fail = () => { throw new LlpApiError(502, "service_unavailable"); };
  if (!isRecord(result)) return fail();
  const entries = Array.isArray(result.applications) ? result.applications : undefined;
  if (!entries || entries.length > 100) return fail();
  const cursor = result.nextCursor;
  if (cursor !== undefined && cursor !== null &&
      !(typeof cursor === "string" && cursor.length > 0 && cursor.length <= 512)) return fail();
  const applications: DraftSummary[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.id !== "string" ||
        !draftIdPattern.test(entry.id) || seen.has(entry.id) ||
        (entry.type !== undefined && !boundedString(entry.type, 64)) ||
        (entry.status !== undefined && !boundedString(entry.status, 32)) ||
        (entry.revision !== undefined &&
          !(Number.isSafeInteger(entry.revision) && (entry.revision as number) >= 0))) return fail();
    seen.add(entry.id);
    const createdAt = projectTimestamp(entry.createdAt);
    const updatedAt = projectTimestamp(entry.updatedAt);
    const submittedAt = projectTimestamp(entry.submittedAt);
    applications.push({
      id: entry.id,
      ...(typeof entry.type === "string" && entry.type && { type: entry.type }),
      ...(typeof entry.status === "string" && entry.status && { status: entry.status }),
      ...(typeof entry.revision === "number" && { revision: entry.revision }),
      ...(createdAt && { createdAt }),
      ...(updatedAt && { updatedAt }),
      ...(submittedAt && { submittedAt }),
    });
  }
  return {
    applications,
    ...(typeof cursor === "string" && { nextCursor: cursor }),
  };
}

export async function listDrafts(
  user: User, { limit = 20, cursor }: { limit?: number; cursor?: string } = {},
): Promise<DraftListPage> {
  const boundedLimit = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
  const query = new URLSearchParams({ limit: String(boundedLimit) });
  if (cursor) query.set("cursor", cursor);
  return projectDraftList(await request<unknown>(user, `/applications?${query}`));
}

function projectFieldRecords(value: unknown): FieldRecords | undefined {
  if (!isRecord(value) || Object.keys(value).length > 64) return undefined;
  const fields: FieldRecords = {};
  for (const [key, record] of Object.entries(value)) {
    if (key.length > 64 || !isRecord(record) ||
        !(record.value === null || boundedString(record.value, 20_000)) ||
        !boundedString(record.source, 32) || record.source.length === 0 ||
        !Number.isSafeInteger(record.revision) || (record.revision as number) < 0) return undefined;
    let provenance: FieldRecord["provenance"];
    if (record.provenance !== undefined && record.provenance !== null) {
      if (!isRecord(record.provenance) ||
          (record.provenance.type !== undefined && !boundedString(record.provenance.type, 32)) ||
          (record.provenance.jobId !== undefined &&
            !(typeof record.provenance.jobId === "string" && draftIdPattern.test(record.provenance.jobId)))) {
        return undefined;
      }
      provenance = {
        type: record.provenance.type as SlotType | undefined,
        jobId: record.provenance.jobId as string | undefined,
      };
    }
    fields[key] = {
      value: record.value as string | null,
      source: record.source,
      revision: record.revision as number,
      ...(provenance !== undefined && { provenance }),
    };
  }
  return fields;
}

/**
 * Bounded projection of a draft response, like projectSlotStatus: a malformed
 * payload fails closed as service_unavailable instead of white-screening the
 * editor on a nested access (M3). Unknown keys are dropped.
 */
export function projectDraft(result: unknown, id: string): Draft {
  const fail = () => { throw new LlpApiError(502, "service_unavailable"); };
  if (!isRecord(result) || result.id !== id ||
      !Number.isSafeInteger(result.revision) || (result.revision as number) < 0 ||
      !boundedString(result.status, 32) || result.status.length === 0 ||
      !Array.isArray(result.partners) || result.partners.length > 200 ||
      (result.submittedAt !== undefined &&
        !(typeof result.submittedAt === "string" && Number.isFinite(Date.parse(result.submittedAt))))) {
    return fail();
  }
  const fields = projectFieldRecords(result.fields);
  if (!fields) return fail();
  const partners: Partner[] = [];
  const seen = new Set<string>();
  for (const partner of result.partners) {
    if (!isRecord(partner) || !boundedString(partner.id, 64) || partner.id.length === 0 ||
        seen.has(partner.id) ||
        !Number.isSafeInteger(partner.generation) || (partner.generation as number) < 0) return fail();
    const partnerFields = projectFieldRecords(partner.fields);
    if (!partnerFields) return fail();
    seen.add(partner.id);
    partners.push({
      id: partner.id, generation: partner.generation as number, fields: partnerFields,
      ...(typeof partner.processingStatus === "string" &&
        partnerProcessingStatuses.has(partner.processingStatus)
        ? { processingStatus: partner.processingStatus as PartnerProcessingStatus }
        : {}),
    });
  }
  return {
    id, status: result.status, revision: result.revision as number, fields, partners,
    ...(typeof result.submittedAt === "string" && { submittedAt: result.submittedAt }),
  };
}

export async function getDraft(user: User, id: string) {
  return projectDraft(await request<unknown>(user, draftPath(id)), id);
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
  // Drop no-op edits at the payload boundary too: restating the saved value
  // as "manual" would downgrade its provenance (M1). New partners have no
  // saved values, so their fields pass through untouched.
  // PAN is document-derived only: a manual panNumber edit (e.g. retained
  // from before the manual field was removed) never enters the PATCH, so it
  // cannot overwrite a confirmed/extracted PAN. Identity acceptances for
  // panNumber still travel via identityAcceptances below.
  const normalize = (fields: FieldEdits, saved?: FieldRecords) => Object.fromEntries(
    Object.entries(fields)
      .filter(([key]) => key !== "panNumber")
      .map(([key, value]) => [key, value.trim() || null] as const)
      .filter(([key, value]) => !saved || value !== (saved[key]?.value ?? null))
  );
  const savedPartner = (id: string) => draft.partners?.find((partner) => partner.id === id)?.fields;
  return request<{ revision: number }>(user, draftPath(draft.id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      revision: draft.revision,
      fields: normalize(edits.fields, draft.fields),
      partners: edits.partners.map((partner) => partner.op === "remove"
        ? partner
        : {
          id: partner.id,
          op: partner.op,
          fields: normalize(partner.op === "edit" && partner.identityAcceptances
            ? Object.fromEntries(Object.entries(partner.fields)
              .filter(([key]) => !Object.prototype.hasOwnProperty.call(partner.identityAcceptances, key)))
            : partner.fields, partner.op === "edit" ? savedPartner(partner.id) : undefined),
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
  if (!Number.isSafeInteger(sequence) || sequence < 0 || !boundedString(status, 32) ||
      (jobId !== undefined && !boundedString(jobId, 64)) ||
      (reason !== undefined && !boundedString(reason, 64))) {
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
    applicationRevision: Number.isSafeInteger(applicationRevision) && (applicationRevision as number) >= 0 ? applicationRevision : undefined,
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

export const activeSlotStatuses = new Set(["queued", "uploaded", "processing", "awaiting-agent"]);

/**
 * Bounded slot polling (B4): keep polling while processing is active or the
 * last check failed transiently, with backoff instead of the old success-only
 * 10-minute window after which a transient error or slow job stranded the
 * screen. 429 honours Retry-After (floored at 60s, capped at 5 minutes).
 * Returns false only for a settled status with no error.
 */
export function slotPollIntervalMs({ status, failureCount, errorStatus, retryAfter, attempts }: {
  status?: string;
  failureCount: number;
  errorStatus?: number;
  retryAfter?: number;
  attempts: number;
}): number | false {
  if (failureCount > 0) {
    if (errorStatus === 429) return Math.min(Math.max((retryAfter ?? 60) * 1000, 60_000), 300_000);
    if (errorStatus === 401 || errorStatus === 403 || errorStatus === 404) return false;
    return Math.min(5_000 * 2 ** Math.min(failureCount - 1, 3), 30_000);
  }
  if (!status || !activeSlotStatuses.has(status)) return false;
  return attempts < 24 ? 5_000 : attempts < 56 ? 15_000 : 30_000;
}
