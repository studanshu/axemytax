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

/**
 * In-flight identity uploads, keyed `${partnerId}:${slotType}`, lifted to
 * the editor (B2). "preparing" covers everything from the Upload click
 * until the PUT starts: the silent save-before-first-upload, waiting for
 * a save already in flight, and reading the slot sequence. It is
 * registered from preparation start, so navigation, partner
 * removal/role, submission and manual-save guards all see the upload
 * before any bytes move — in particular after the silent save clears
 * the pending edits, when the preparing upload is the only unsaved work
 * left and the guards must not drop.
 */
export type UploadActivity = Record<string, "preparing" | "uploading" | "unresolved">;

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
 * Save decision (B2): a preparing or actively uploading file blocks a
 * manual save, because the save could change the partner's role or
 * remove them mid-PUT, and a preparing upload may itself be running the
 * silent save. An unresolved (outcome-unknown) upload blocks only a
 * save that removes that partner; other edits may still be saved, and
 * the upload stays retryable. (The silent save itself does not consult
 * this predicate; it is coordinated by createSaveUploadCoordinator.)
 */
export function saveBlockedByUploads(edits: DraftEdits, uploads: UploadActivity) {
  const activities = Object.values(uploads);
  if (activities.includes("preparing") || activities.includes("uploading")) return true;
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
 * Shared coordination for draft saves and identity-upload execution.
 *
 * A save (manual Save or the silent save-before-first-upload) and an
 * upload's execution (slot-sequence read + PUT) must never overlap:
 * saving mid-PUT could change the partner's role or remove them under
 * the upload (B2), and a PUT starting mid-save — e.g. an existing
 * partner's upload clicked while another partner's auto-save PATCH is
 * in flight — races the save's revision and refetch. Uploads still run
 * in parallel with each other, and concurrent saves join one save
 * instead of issuing parallel PATCHes against the same revision.
 *
 * This is a readers/writer lock with writer preference: runSave is the
 * exclusive writer (single-flight, joinable), runUpload is a shared
 * reader. A save requested while PUTs are active queues behind them
 * and blocks later uploads from starting, so it cannot starve; an
 * upload requested while a save is queued or running waits, then runs
 * once the save settles — queued, never rejected or interrupted.
 * Reservations are made synchronously when a waiter is released, so a
 * same-tick newcomer cannot slip between release and resumption.
 * A failed save or upload releases its hold so retries can proceed.
 */
export function createSaveUploadCoordinator() {
  let saveInFlight: Promise<boolean> | undefined;
  let saveRunning = false;
  let activeUploads = 0;
  let saveWaiter: (() => void) | undefined;
  const uploadWaiters: (() => void)[] = [];

  function releaseUploads() {
    // Reserve each woken upload's slot before resolving it: a save
    // requested in the same tick must see these uploads as active.
    const waiters = uploadWaiters.splice(0);
    activeUploads += waiters.length;
    waiters.forEach((wake) => wake());
  }

  return {
    runSave(task: () => Promise<boolean>): Promise<boolean> {
      if (saveInFlight) return saveInFlight;
      saveInFlight = (async () => {
        if (activeUploads > 0 || saveRunning) {
          await new Promise<void>((resolve) => { saveWaiter = resolve; });
        } else {
          saveRunning = true;
        }
        try {
          return await task();
        } finally {
          saveRunning = false;
          saveInFlight = undefined;
          releaseUploads();
        }
      })();
      return saveInFlight;
    },
    runUpload<T>(task: () => Promise<T>): Promise<T> {
      const start = async () => {
        try {
          return await task();
        } finally {
          activeUploads -= 1;
          if (activeUploads === 0 && saveWaiter) {
            const wake = saveWaiter;
            saveWaiter = undefined;
            // Reserve the writer hold before waking the save, so an
            // upload requested in the same tick queues behind it.
            saveRunning = true;
            wake();
          }
        }
      };
      // A queued (waiting) save also blocks new uploads: writer
      // preference, so a stream of uploads cannot starve the save.
      if (saveRunning || saveWaiter || saveInFlight) {
        return new Promise<void>((resolve) => { uploadWaiters.push(resolve); })
          .then(start);
      }
      activeUploads += 1;
      return start();
    },
    get saveBusy() {
      return Boolean(saveInFlight);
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
