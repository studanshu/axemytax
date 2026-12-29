import type { Draft, DraftEdits, FieldEdits, FieldRecords, PartnerEdit } from "api/llpDraft";

export const emptyEdits = (): DraftEdits => ({ fields: {}, partners: [] });

export function hasEdits(edits: DraftEdits) {
  return Object.keys(edits.fields).length > 0 || edits.partners.length > 0;
}

/** Canonical form a field edit takes on save: trimmed, PAN upper-cased, blank = cleared. */
export function normalizeFieldValue(key: string, raw: string): string | null {
  return (key === "panNumber" ? raw.trim().toUpperCase() : raw.trim()) || null;
}

/**
 * Apply one manual field edit, dropping it when it merely restates the saved
 * value. A no-op edit must never be saved: saving it as "manual" would
 * downgrade confirmed/extraction provenance for the same value (M1).
 */
export function applyFieldEdit(
  edits: FieldEdits, saved: FieldRecords, key: string, value: string,
): FieldEdits {
  const next = { ...edits };
  if (normalizeFieldValue(key, value) === (saved[key]?.value ?? null)) delete next[key];
  else next[key] = value;
  return next;
}

function remainingFields(saved: FieldRecords, pending: FieldEdits): FieldEdits {
  // Drop edits equal to the saved value whatever its source (manual,
  // extraction, confirmed, cleared): restating it is not a change (M1).
  return Object.fromEntries(Object.entries(pending).filter(([key, raw]) =>
    normalizeFieldValue(key, raw) !== (saved[key]?.value ?? null)));
}

export type RebaseConflict =
  | {
      kind: "field";
      partnerId?: string;
      key: string;
      /** The owner's unsaved value, kept out of the saveable edits. */
      pendingValue: string;
      /** The newer saved value that a blind rebase would have overwritten. */
      savedValue: string | null;
    }
  | { kind: "remove"; partnerId: string };

/**
 * Three-way rebase of pending edits onto a freshly loaded draft.
 *
 * `base` is the draft the edits were made against. When the saved value of a
 * field the owner also edited has moved since `base`, neither side wins
 * silently: the pending edit is dropped from the saveable set and reported
 * in `conflicts` with both values, so the next save cannot overwrite the
 * newer saved value unnoticed. A pending partner removal likewise conflicts
 * when that partner changed since `base`, or was not in `base` at all.
 * Without `base` divergence cannot be ruled out, so rebase fails closed:
 * every pending field edit/removal conflicts instead of pairing blindly with
 * the fresh revision (only a genuinely new partner add, which cannot
 * overwrite a saved value, and already-applied edits survive).
 */
export function rebaseEdits(draft: Draft, pending: DraftEdits, base?: Draft) {
  const byId = new Map(draft.partners.map((partner) => [partner.id, partner]));
  const baseById = new Map((base?.partners ?? []).map((partner) => [partner.id, partner]));
  const conflicts: RebaseConflict[] = [];
  let unavailable = false;
  let reviewAgain = false;

  function rebaseFields(
    saved: FieldRecords, baseFields: FieldRecords | undefined,
    fields: FieldEdits, partnerId?: string,
  ): FieldEdits {
    const kept = remainingFields(saved, fields);
    if (!baseFields) {
      for (const [key, raw] of Object.entries(kept)) {
        conflicts.push({ kind: "field", partnerId, key, pendingValue: raw,
          savedValue: saved[key]?.value ?? null });
        delete kept[key];
      }
      return kept;
    }
    for (const [key, raw] of Object.entries(kept)) {
      const baseValue = baseFields[key]?.value ?? null;
      const savedValue = saved[key]?.value ?? null;
      if (savedValue !== baseValue && normalizeFieldValue(key, raw) !== savedValue) {
        conflicts.push({ kind: "field", partnerId, key, pendingValue: raw, savedValue });
        delete kept[key];
      }
    }
    return kept;
  }

  function partnerChangedSinceBase(id: string) {
    const saved = byId.get(id);
    const before = baseById.get(id);
    if (!saved) return false;
    // No base, or the partner appeared after the base: a pending removal
    // cannot be proven to target the partner the owner saw, so it conflicts.
    if (!base || !before) return true;
    const keys = new Set([...Object.keys(saved.fields), ...Object.keys(before.fields)]);
    return [...keys].some((key) =>
      (saved.fields[key]?.value ?? null) !== (before.fields[key]?.value ?? null) ||
      saved.fields[key]?.source !== before.fields[key]?.source);
  }

  const partners = pending.partners.flatMap<PartnerEdit>((change) => {
    const saved = byId.get(change.id);
    if (change.op === "remove") {
      if (!saved) return [];
      if (partnerChangedSinceBase(change.id)) {
        conflicts.push({ kind: "remove", partnerId: change.id });
        return [];
      }
      return [change];
    }
    if (!saved) {
      if (change.op === "add") return [change];
      unavailable = true;
      if (change.identityAcceptances &&
          Object.keys(change.identityAcceptances).length) reviewAgain = true;
      return [];
    }
    const manual = { ...change.fields };
    if (change.op === "edit" && change.identityAcceptances) {
      for (const [key, choice] of Object.entries(change.identityAcceptances)) {
        const field = saved.fields[key];
        const committed = field?.source === "confirmed" && field.value === choice.value &&
          field.provenance?.jobId === choice.jobId && field.provenance?.type === choice.type;
        if (committed) delete manual[key];
        else reviewAgain = true;
      }
    }
    // A partner absent from `base` (add already saved by a lost-response
    // save, or appeared after the edits were made) rebases against empty
    // base fields: equal values reconcile, differing values conflict.
    const fields = rebaseFields(
      saved.fields, base ? baseById.get(change.id)?.fields ?? {} : undefined,
      manual, change.id,
    );
    return Object.keys(fields).length ? [{ id: change.id, op: "edit", fields }] : [];
  });
  return {
    edits: { fields: rebaseFields(draft.fields, base?.fields, pending.fields), partners },
    unavailable,
    reviewAgain,
    conflicts,
  };
}

/** In-flight identity uploads, keyed `${partnerId}:${slotType}`, lifted to the editor (B2). */
export type UploadActivity = Record<string, "uploading" | "unresolved">;

export function hasUnsavedWork(edits: DraftEdits, uploads: UploadActivity) {
  return hasEdits(edits) || Object.keys(uploads).length > 0;
}

export function partnerUploadBusy(uploads: UploadActivity, partnerId: string) {
  return Object.keys(uploads).some((key) => key.startsWith(`${partnerId}:`));
}

/** Submission snapshots saved data only, so any unresolved upload blocks it. */
export function submitBlockedByUploads(uploads: UploadActivity) {
  return Object.keys(uploads).length > 0;
}

/**
 * Save decision (B2): an actively uploading file blocks saving, because the
 * save could change the partner's role or remove them mid-PUT. An unresolved
 * (outcome-unknown) upload blocks only a save that removes that partner;
 * other edits may still be saved, and the upload stays retryable.
 */
export function saveBlockedByUploads(edits: DraftEdits, uploads: UploadActivity) {
  if (Object.values(uploads).includes("uploading")) return true;
  return edits.partners.some((change) =>
    change.op === "remove" && partnerUploadBusy(uploads, change.id));
}

/**
 * Unsaved edits retained above the editor (B1) together with the base draft
 * they were made against. The two travel as one record so no restore path
 * can pair the edits with a freshly loaded revision without the base the
 * three-way rebase needs (B3 close/reopen recurrence).
 */
export type RetainedEdits = { edits: DraftEdits; base?: Draft };

/**
 * Pair retained edits with a freshly loaded draft: close/reopen, hash flip
 * away/back, remount and draft switch all restore through here, running the
 * same three-way conflict detection as an in-editor reload. Callers adopt
 * the fresh draft as the new base alongside the returned edits.
 */
export function restoreEdits(fresh: Draft, retained: RetainedEdits) {
  return rebaseEdits(fresh, retained.edits, retained.base);
}

/**
 * Single-flight gate for draft saves. Manual Save and the silent
 * save-before-first-upload share one gate, so concurrent upload clicks on
 * several slots (or a manual save racing an auto-save) join the in-flight
 * save instead of issuing parallel PATCHes against the same revision.
 * A failed save releases the gate so the next attempt can retry.
 */
export function createSaveGate() {
  let inFlight: Promise<boolean> | undefined;
  return {
    run(task: () => Promise<boolean>): Promise<boolean> {
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          return await task();
        } finally {
          inFlight = undefined;
        }
      })();
      return inFlight;
    },
    get busy() {
      return Boolean(inFlight);
    },
  };
}

/**
 * Upload precondition: the backend only accepts identity documents for a
 * partner that exists in the saved draft, but the upload section is shown
 * on every partner card, including a brand-new unsaved partner. When the
 * partner is not saved yet, `save` runs first (silently, in the editor)
 * and the upload proceeds only when it reports success; a failed save
 * resolves false so the caller aborts the upload and surfaces the error
 * instead of PUTting a document at a partner the backend does not know.
 */
export async function ensurePartnerSavedBeforeUpload({ partnerId, savedPartnerIds, save }: {
  partnerId: string;
  savedPartnerIds: readonly string[];
  save: () => Promise<boolean>;
}): Promise<boolean> {
  if (savedPartnerIds.includes(partnerId)) return true;
  return save();
}
