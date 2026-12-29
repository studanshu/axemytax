import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { FormEvent } from "react";
import type { User } from "firebase/auth";
import { useQueryClient } from "@tanstack/react-query";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Grid from "@mui/material/Grid";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKInput from "components/MKInput";
import MKTypography from "components/MKTypography";
import type { LlpField } from "assets/data/LLPApplication/types";
import { llpFormData } from "assets/data/LLPApplication";
import { getDraft, isAuthError, LlpApiError, saveDraft, submitDraft } from "api/llpDraft";
import type { Draft, DraftEdits, FieldEdits, FieldRecords, IdentityChoice, IdentityChoices, IdentityProcessing, PartnerEdit, SubmissionProblems } from "api/llpDraft";
import {
  applyFieldEdit, createSaveUploadCoordinator, emptyEdits, ensurePartnerSavedBeforeUpload,
  hasEdits, hasUnsavedWork, partnerUploadBusy, restoreEdits,
  saveBlockedByUploads, submitBlockedByUploads,
} from "api/llpDraftEdits";
import type { RebaseConflict, RetainedEdits, UploadActivity } from "api/llpDraftEdits";
import { anchorLeavesDraft, shouldBlockNavigation } from "api/llpNavigationGuard";
import IdentityUpload from "pages/LLPApplication/IdentityUpload";
import IdentityReview from "pages/LLPApplication/IdentityReview";

const { copy, businessFields, partnerFields, partnerReviewFields, panField, identitySlots } = llpFormData;

function Fields({ definitions, saved, edits, suggestions, disabled, onEdit, onUndo }: {
  definitions: LlpField[];
  saved: FieldRecords;
  edits: FieldEdits;
  suggestions?: IdentityChoices;
  disabled: boolean;
  onEdit: (key: string, value: string) => void;
  onUndo?: (key: string) => void;
}) {
  return (
    <Grid container spacing={2}>
      {definitions.map(({ key, label, kind, limit }) => {
        const value = suggestions?.[key]?.value ?? edits[key] ?? saved[key]?.value ?? "";
        const invalidCapital = kind === "capital" && value.trim() !== "" &&
          !/^\d{1,15}(\.\d{1,2})?$/.test(value.trim());
        return (
          <Grid item xs={12} sm={kind === "long" ? 12 : 6} key={key}>
            <MKInput
              fullWidth label={label} value={value} disabled={disabled}
              autoComplete="off"
              type={kind === "date" ? "date" : "text"}
              multiline={kind === "long"} minRows={kind === "long" ? 2 : undefined}
              InputLabelProps={kind === "date" ? { shrink: true } : undefined}
              inputProps={{ maxLength: limit, inputMode: kind === "capital" ? "decimal" : undefined }}
              onChange={(event) => onEdit(key, event.target.value)}
              error={invalidCapital}
              helperText={invalidCapital ? copy.capitalFormat :
                suggestions?.[key] ? copy.selectedSuggestion :
                edits[key] !== undefined ? undefined :
                saved[key]?.source === "extraction" ? copy.tentative :
                saved[key]?.source === "confirmed" ? copy.confirmedSuggestion : undefined}
            />
            {suggestions?.[key] && onUndo && (
              <MKButton type="button" color="info" variant="text" size="small" disabled={disabled}
                aria-label={`${copy.undoSuggestion}: ${label}`} onClick={() => onUndo(key)}>
                {copy.undoSuggestion}
              </MKButton>
            )}
          </Grid>
        );
      })}
    </Grid>
  );
}

export default function DraftEditor({
  user, id, retained, setRetained, onClose, onSignOut, onUnsavedChange, onLeaveApproved,
}: {
  user: User;
  id: string;
  /**
   * Lifted to the parent so a hash flip away and back restores edits (B1),
   * together with the base draft they were made against so restoring them
   * onto a fresh revision conflict-checks instead of overwriting (B3).
   */
  retained: RetainedEdits;
  setRetained: Dispatch<SetStateAction<RetainedEdits>>;
  onClose: () => void;
  onSignOut: () => void;
  onUnsavedChange: (unsaved: boolean) => void;
  onLeaveApproved: () => void;
}) {
  const queryClient = useQueryClient();
  const edits = retained.edits;
  const setEdits = useCallback((update: SetStateAction<DraftEdits>) =>
    setRetained((previous) => ({
      ...previous,
      edits: typeof update === "function"
        ? (update as (value: DraftEdits) => DraftEdits)(previous.edits)
        : update,
    })), [setRetained]);
  const retainedRef = useRef(retained);
  retainedRef.current = retained;
  const [draft, setDraft] = useState<Draft>();
  const [step, setStep] = useState<"uploads" | "review">("uploads");
  const reviewing = step === "review";
  const stepHeading = useId();
  const confirmationHeading = useId();

  useEffect(() => {
    document.getElementById(stepHeading)?.focus({ preventScroll: true });
  }, [step, stepHeading, draft?.status]);
  const [action, setAction] = useState<"load" | "save" | "submit">();
  const [confirming, setConfirming] = useState(false);
  const [submissionProblems, setSubmissionProblems] = useState<SubmissionProblems>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [needsReload, setNeedsReload] = useState(false);
  const [uploads, setUploads] = useState<UploadActivity>({});
  // Latest-state refs for the silent save-before-upload path, which runs
  // from slot components whose closures may predate the latest edits.
  const draftRef = useRef<Draft | undefined>(undefined);
  const needsReloadRef = useRef(false);
  const coordinatorRef = useRef(createSaveUploadCoordinator());
  const [conflicts, setConflicts] = useState<RebaseConflict[]>([]);
  const [reauth, setReauth] = useState(false);
  const dirty = hasEdits(edits);
  const unsaved = hasUnsavedWork(edits, uploads);
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;
  draftRef.current = draft;
  needsReloadRef.current = needsReload;
  const onActivityChange = useCallback((key: string, activity: UploadActivity[string] | undefined) => {
    setUploads((previous) => {
      if (previous[key] === activity) return previous;
      const next = { ...previous };
      if (activity) next[key] = activity;
      else delete next[key];
      return next;
    });
  }, []);

  useEffect(() => {
    let active = true;
    // Base captured before the fetch: edits typed while it is in flight were
    // still made against that base, so the restore below three-way checks
    // the latest retained edits against it.
    const baseAtLoad = retainedRef.current.base;
    setAction("load");
    setError("");
    getDraft(user, id).then(
      (data) => {
        if (!active) return;
        if (data.status === "submitted") {
          setDraft(data);
          setRetained({ edits: emptyEdits(), base: data });
          return;
        }
        // Close/reopen, hash flip, remount and draft switch all land here:
        // retained edits pair with the fresh revision only through the same
        // three-way rebase reload() runs, conflicts surfaced and dropped
        // from the saveable set (B3).
        const restored = restoreEdits(data, {
          edits: retainedRef.current.edits, base: baseAtLoad,
        });
        setDraft(data);
        setRetained({ edits: restored.edits, base: data });
        if (restored.conflicts.length) {
          setConflicts((previous) => [...previous, ...restored.conflicts.filter(
            (conflict) => !previous.some(
              (seen) => JSON.stringify(seen) === JSON.stringify(conflict)))]);
        }
        if (restored.unavailable) setError(copy.unavailablePartner);
        else if (restored.reviewAgain) setMessage(copy.reviewAgain);
      },
      (failure) => {
        if (!active) return;
        if (isAuthError(failure)) { setReauth(true); setError(copy.sessionExpired); }
        else setError(failure instanceof LlpApiError && failure.status === 404
          ? copy.denied : copy.loadFailed);
      },
    ).finally(() => { if (active) setAction(undefined); });
    return () => { active = false; };
  }, [id, setRetained, user]);

  // One unsaved-work predicate guards tab close, in-app links, Back and the
  // close/sign-out buttons (B1). A sentinel history entry with the same URL
  // lets Back ask before the router unmounts the editor.
  const sentinelRef = useRef(false);
  const suppressPopRef = useRef(false);
  useEffect(() => {
    onUnsavedChange(unsaved);
    return () => onUnsavedChange(false);
  }, [onUnsavedChange, unsaved]);
  useEffect(() => {
    if (!unsaved) return undefined;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [unsaved]);
  useEffect(() => {
    if (unsaved && !sentinelRef.current) {
      window.history.pushState({ llpUnsavedGuard: id }, "", window.location.href);
      sentinelRef.current = true;
    } else if (!unsaved && sentinelRef.current) {
      sentinelRef.current = false;
      suppressPopRef.current = true;
      window.history.back();
    }
  }, [id, unsaved]);
  useEffect(() => {
    function onPopState() {
      if (suppressPopRef.current) { suppressPopRef.current = false; return; }
      if (!sentinelRef.current) return;
      if (!unsavedRef.current) { sentinelRef.current = false; return; }
      if (window.confirm(copy.leaveDraft)) {
        sentinelRef.current = false;
        onLeaveApproved();
        window.history.back();
      } else {
        window.history.pushState({ llpUnsavedGuard: id }, "", window.location.href);
      }
    }
    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 ||
          event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const leaves = anchorLeavesDraft(window.location.href, {
        href: anchor.href, target: anchor.target, download: anchor.hasAttribute("download"),
      });
      if (!shouldBlockNavigation(unsavedRef.current, leaves)) return;
      if (window.confirm(copy.leaveDraft)) onLeaveApproved();
      else { event.preventDefault(); event.stopPropagation(); }
    }
    window.addEventListener("popstate", onPopState);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("popstate", onPopState);
      document.removeEventListener("click", onClick, true);
    };
  }, [id, onLeaveApproved]);

  function leave(callback: () => void) {
    if (!unsaved || window.confirm(copy.leaveDraft)) {
      onLeaveApproved();
      callback();
    }
  }

  async function reload() {
    setAction("load");
    setMessage("");
    setError("");
    setSubmissionProblems(undefined);
    setConflicts([]);
    try {
      const latest = await getDraft(user, id);
      if (latest.status === "submitted") {
        setDraft(latest);
        setRetained({ edits: emptyEdits(), base: latest });
        setNeedsReload(false);
        return;
      }
      // Fall back to the retained base when the current draft was cleared
      // (denied load): rebasing without a base would pair stale edits with
      // the fresh revision unchecked.
      const rebased = restoreEdits(latest, { edits, base: draft ?? retained.base });
      setDraft(latest);
      setRetained({ edits: rebased.edits, base: latest });
      setConflicts(rebased.conflicts);
      setError(rebased.unavailable ? copy.unavailablePartner : "");
      await queryClient.invalidateQueries({ queryKey: ["llp-slot", user.uid, id] });
      setNeedsReload(false);
      setMessage(rebased.reviewAgain ? copy.reviewAgain : copy.refreshed);
    } catch (failure) {
      const denied = failure instanceof LlpApiError && failure.status === 404;
      if (denied) setDraft(undefined);
      if (isAuthError(failure)) { setReauth(true); setError(copy.sessionExpired); }
      else setError(denied ? copy.denied : copy.loadFailed);
    } finally {
      setAction(undefined);
    }
  }

  /**
   * One save implementation for the Save button and the silent
   * save-before-first-upload. Returns whether the edits are now saved;
   * failures surface in the editor error area either way (a silent save
   * must never fail silently). On success the fresh draft is adopted as
   * the new retained base with edits cleared, exactly as a manual save,
   * so the B1/B3 retained-edits protections are unchanged.
   */
  async function performSave(snapshot: DraftEdits, silent: boolean): Promise<boolean> {
    const current = draftRef.current;
    if (!current || current.status !== "draft" || needsReloadRef.current) return false;
    if (snapshot.partners.length > 50) {
      setError(copy.patchTooLarge);
      return false;
    }
    const invalidCapital = [
      snapshot.fields.totalCapitalContribution,
      ...snapshot.partners.flatMap((partner) => partner.op === "remove" ? [] : [partner.fields.capitalContribution]),
    ].some((value) => Boolean(value?.trim()) && !/^\d{1,15}(\.\d{1,2})?$/.test(value!.trim()));
    if (invalidCapital) {
      setError(copy.capitalFormat);
      return false;
    }
    setAction("save");
    setMessage("");
    setError("");
    setSubmissionProblems(undefined);
    let saved = false;
    try {
      await saveDraft(user, current, snapshot);
      saved = true;
      const fresh = await getDraft(user, id);
      draftRef.current = fresh;
      setDraft(fresh);
      setRetained({ edits: emptyEdits(), base: fresh });
      setConflicts([]);
      if (!silent) setMessage(copy.saved);
      return true;
    } catch (failure) {
      const code = failure instanceof LlpApiError ? failure.code : "";
      const rejected = code === "invalid_draft_patch" || code === "draft_patch_too_large";
      const missing = failure instanceof LlpApiError && failure.status === 404;
      if (saved && missing) setDraft(undefined);
      if (isAuthError(failure)) {
        setReauth(true);
        setError(copy.sessionExpired);
        return false;
      }
      setNeedsReload(!rejected);
      setError(
        code === "draft_patch_too_large" ? copy.patchTooLarge :
        rejected ? copy.invalidPatch :
        failure instanceof LlpApiError && failure.status === 409 ? copy.saveConflict :
        missing ? (saved ? copy.denied : copy.saveConflict) : copy.saveFailed
      );
      return false;
    } finally {
      setAction(undefined);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || draft.status !== "draft" || action || !dirty || needsReload) return;
    if (saveBlockedByUploads(edits, uploads)) { setError(copy.uploadBlocksSave); return; }
    // Snapshot inside the coordinator task: if this save queues behind
    // a sending PUT, edits typed while it waits are included instead
    // of being cleared by the save's adoption of the fresh draft.
    await coordinatorRef.current.runSave(
      () => performSave(retainedRef.current.edits, false));
  }

  /**
   * Silent save before a partner's first upload. The upload section is
   * visible on every partner card, but the backend only accepts documents
   * for a saved partner, so an unsaved (just-added) partner's details —
   * with the rest of the current edits, through the same save path and
   * retained-base adoption as the Save button — are saved invisibly
   * first. Concurrent slot uploads join one save via the coordinator;
   * an upload already sending for another partner finishes first, and
   * one clicked during the save queues behind it (B2: never save
   * mid-PUT, never PUT mid-save). Resolves false, with the error
   * surfaced, when the save
   * fails or the partner is no longer in the draft, so the slot aborts
   * instead of uploading against an unknown partner.
   */
  const ensurePartnerSaved = useCallback(async (partnerId: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const savedIds = draftRef.current?.partners.map((partner) => partner.id) ?? [];
      const ready = await ensurePartnerSavedBeforeUpload({
        partnerId,
        savedPartnerIds: savedIds,
        save: async () => {
          if (!hasEdits(retainedRef.current.edits)) return false;
          // The coordinator queues this save behind any PUT already
          // sending (never save mid-PUT, B2) and queues later upload
          // executions behind it, so an existing partner's upload
          // clicked during this auto-save waits instead of racing it.
          return coordinatorRef.current.runSave(
            () => performSave(retainedRef.current.edits, true));
        },
      });
      if (draftRef.current?.partners.some((partner) => partner.id === partnerId)) return true;
      if (!ready) break;
      // The joined save predated this partner (e.g. a manual save was in
      // flight); loop to save the current edits, unless the partner was
      // removed meanwhile.
      const pending = retainedRef.current.edits.partners
        .some((change) => change.id === partnerId && change.op === "add");
      if (!pending) break;
    }
    if (!draftRef.current?.partners.some((partner) => partner.id === partnerId)) {
      setError((previous) => previous || copy.autoSaveFailed);
      return false;
    }
    return true;
    // performSave reads only refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, user]);

  async function submit() {
    setConfirming(false);
    if (!draft || draft.status !== "draft" || action || dirty || needsReload) return;
    if (submitBlockedByUploads(uploads)) { setError(copy.uploadBlocksSubmit); return; }
    setAction("submit");
    setMessage("");
    setError("");
    setSubmissionProblems(undefined);
    try {
      const receipt = await submitDraft(user, draft);
      const submitted = { ...draft, ...receipt };
      setDraft(submitted);
      setRetained({ edits: emptyEdits(), base: submitted });
    } catch (failure) {
      const apiError = failure instanceof LlpApiError ? failure : undefined;
      if (isAuthError(failure)) {
        setReauth(true);
        setError(copy.sessionExpired);
      } else if (apiError?.code === "submission_incomplete") {
        setSubmissionProblems(apiError.submissionProblems ??
          { missingFields: [], incompletePartners: [], needsDesignatedPartners: false });
        setError(copy.submission.incomplete);
      } else if (apiError?.code === "submission_too_large") {
        setError(copy.submission.tooLarge);
      } else {
        setNeedsReload(true);
        setError(apiError?.status === 409 ? copy.submission.conflict : copy.submission.failed);
      }
    } finally {
      setAction(undefined);
    }
  }

  function setPartner(change: PartnerEdit) {
    setEdits((previous) => ({
      ...previous,
      partners: [...previous.partners.filter((item) => item.id !== change.id), change],
    }));
    setMessage("");
  }

  function clearPartner(id: string) {
    setEdits((previous) => ({
      ...previous, partners: previous.partners.filter((item) => item.id !== id),
    }));
    setMessage("");
  }

  const controls = (
    <>
      <Stack direction="row" flexWrap="wrap" gap={1}>
        <MKButton type="button" color="info" variant="text" disabled={Boolean(action)}
          onClick={() => leave(onClose)}>{copy.close}</MKButton>
        <MKButton type="button" color="info" variant="text" disabled={Boolean(action)}
          onClick={() => leave(onSignOut)}>{copy.signOut}</MKButton>
      </Stack>
      {reauth && (
        <Stack direction="row" flexWrap="wrap" gap={1} alignItems="center">
          <MKTypography color="error" variant="body2" role="alert">{copy.sessionExpired}</MKTypography>
          <MKButton type="button" color="info" variant="outlined"
            onClick={() => leave(onSignOut)}>{copy.signInAgain}</MKButton>
        </Stack>
      )}
    </>
  );

  if (!draft) return (
    <>
      {controls}
      <MKTypography role={error ? "alert" : "status"}>{error || copy.loading}</MKTypography>
      {error && (
        <MKButton color="info" onClick={reload}>
          {copy.retryLoad}
        </MKButton>
      )}
    </>
  );

  if (draft.status === "submitted") return (
    <>
      {controls}
      <MKTypography id={stepHeading} tabIndex={-1} component="h2" variant="h4" mt={2} mb={1}>
        {copy.submission.received}
      </MKTypography>
      <MKTypography variant="body2" sx={{ overflowWrap: "anywhere" }}>{copy.submission.reference(id)}</MKTypography>
      {draft.submittedAt && (
        <MKTypography variant="body2">
          {copy.submission.time(new Date(draft.submittedAt).toLocaleString())}
        </MKTypography>
      )}
    </>
  );

  const readOnly = draft.status !== "draft";
  const disabled = readOnly || Boolean(action);
  const pending = new Map(edits.partners.map((change) => [change.id, change]));
  // A pending add whose partner is already in the saved draft (the
  // silent save just landed it, edits not yet cleared in this render)
  // must not render a second card for the same partner: duplicate keys
  // remount the card's upload slots and drop their preparing activity
  // from the registry, dropping the guards mid-upload.
  const draftPartnerIds = new Set(draft.partners.map((partner) => partner.id));
  const partners: { id: string; fields: FieldRecords; identityProcessing?: IdentityProcessing }[] = [
    ...draft.partners.filter((partner) => pending.get(partner.id)?.op !== "remove"),
    ...edits.partners.flatMap((change) =>
      change.op === "add" && !draftPartnerIds.has(change.id) ? [{ id: change.id, fields: {} }] : []),
  ];
  const missingBusiness = businessFields.filter(({ key }) => submissionProblems?.missingFields.includes(key));
  const incompletePartners = submissionProblems?.incompletePartners.flatMap(({ id, missingFields }) => {
    const index = partners.findIndex((partner) => partner.id === id);
    const labels = [...partnerFields, panField]
      .filter(({ key }) => missingFields.includes(key)).map(({ label }) => label);
    if (missingFields.includes("role")) labels.unshift(copy.role);
    return index < 0 ? [] : [{ id, label: `${copy.partner(index)} — ${labels.join(", ") || copy.submission.unknownProblems}` }];
  });
  const unknownProblems = Boolean(submissionProblems) && (
    submissionProblems!.missingFields.some((key) => !businessFields.some((field) => field.key === key)) ||
    submissionProblems!.incompletePartners.some(({ id, missingFields }) =>
      !partners.some((partner) => partner.id === id) ||
      missingFields.some((key) => key !== "role" &&
        ![...partnerFields, panField].some((field) => field.key === key))) ||
    (!submissionProblems!.needsDesignatedPartners && !missingBusiness.length && !incompletePartners?.length)
  );

  // Every partner card carries the identity-document section — saved or
  // just added, designated or not, role chosen or not. The backend needs
  // a saved partner before it accepts a document, so the first upload
  // silently saves (ensurePartnerSaved) instead of hiding the section
  // until a manual save + reload.
  const savedPartnerIds = draftPartnerIds;

  return (
    <MKBox component="form" onSubmit={save}>
      {controls}
      <MKTypography variant="body2" mb={2}>{copy.resume}</MKTypography>
      <MKTypography id={stepHeading} tabIndex={-1} component="h2" variant="h4" mt={2} mb={1}>
        {reviewing ? copy.reviewStep : copy.uploadStep}
      </MKTypography>
      {reviewing && <MKTypography variant="body2" mb={2}>{copy.reviewInstructions}</MKTypography>}
      {reviewing && partners.length === 0 && (
        <MKTypography variant="body2" mb={2}>{copy.reviewUnavailable}</MKTypography>
      )}
      <Stack spacing={3}>
        <MKBox hidden={reviewing} component="section" sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: { xs: 2, md: 3 } }}>
          <MKTypography component="h2" variant="h4" mb={1}>{copy.business}</MKTypography>
          <Fields definitions={businessFields} saved={draft.fields} edits={edits.fields} disabled={disabled}
            onEdit={(key, value) => {
              setEdits((previous) => ({
                ...previous, fields: applyFieldEdit(previous.fields, draft.fields, key, value),
              }));
              setMessage("");
            }} />
        </MKBox>
        <MKBox component="section">
          {!reviewing && (
            <>
              <MKTypography component="h2" variant="h4" mb={1}>{copy.partners}</MKTypography>
              <MKTypography variant="body2" mb={2}>{copy.instructions}</MKTypography>
            </>
          )}
          <Stack spacing={2}>
            {partners.map((partner, index) => {
              const change = pending.get(partner.id);
              const values = change && change.op !== "remove" ? change.fields : {};
              const choices = change?.op === "edit" ? change.identityAcceptances ?? {} : {};
              const role = values.role ?? partner.fields.role?.value ?? "";
              const savedPartner = savedPartnerIds.has(partner.id);
              const panValue = choices.panNumber?.value ?? partner.fields.panNumber?.value ?? "";
              function update(key: string, value: string) {
                if (change?.op === "add") {
                  setPartner({ id: partner.id, op: "add", fields: { ...values, [key]: value } });
                  return;
                }
                const fields = applyFieldEdit(values, partner.fields, key, value);
                const next = { ...choices };
                delete next[key];
                if (!Object.keys(fields).length && !Object.keys(next).length) clearPartner(partner.id);
                else setPartner({ id: partner.id, op: "edit", fields, identityAcceptances: next });
              }

              function selectSuggestion(key: string, choice: IdentityChoice) {
                setPartner({
                  id: partner.id, op: "edit", fields: values,
                  identityAcceptances: { ...choices, [key]: choice },
                });
              }

              function undoSuggestion(key: string) {
                const next = { ...choices };
                delete next[key];
                if (!Object.keys(next).length && !Object.keys(values).length) clearPartner(partner.id);
                else setPartner({ id: partner.id, op: "edit", fields: values, identityAcceptances: next });
              }
              return (
                <MKBox key={partner.id} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: { xs: 2, md: 3 } }}>
                  <Stack direction="row" justifyContent="space-between" alignItems="center" mb={1}>
                    <MKTypography component="h3" variant="h5">{copy.partner(index)}</MKTypography>
                    {!reviewing && (
                      <MKButton type="button" variant="text" color="error"
                        disabled={disabled || partnerUploadBusy(uploads, partner.id)}
                        title={partnerUploadBusy(uploads, partner.id) ? copy.uploadBlocksRemove : undefined}
                        onClick={() => change?.op === "add" ? clearPartner(partner.id) : setPartner({ id: partner.id, op: "remove" })}>
                        {copy.remove}
                      </MKButton>
                    )}
                  </Stack>
                  {partner.identityProcessing &&
                    copy.partnerProcessing[partner.identityProcessing.status] && (
                    <MKTypography variant="body2" role="status" mb={1}>
                      {copy.partnerProcessing[partner.identityProcessing.status]}
                      {partner.identityProcessing.counts &&
                        ` ${copy.partnerProcessingCounts(partner.identityProcessing.counts)}`}
                      {partner.identityProcessing.reconciliation?.conflicts.length
                        ? ` ${copy.partnerProcessingConflicts(
                            partner.identityProcessing.reconciliation.conflicts
                              .map((key) => partnerReviewFields
                                .find((field) => field.key === key)?.label ?? key)
                              .join(", "))}`
                        : ""}
                    </MKTypography>
                  )}
                  <MKBox hidden={reviewing}>
                    <MKInput fullWidth select
                      sx={{ mb: 2, "& .MuiSelect-select": { minHeight: 52 } }}
                      label={copy.role} value={role}
                      InputLabelProps={{ shrink: true }}
                      disabled={disabled || partnerUploadBusy(uploads, partner.id)}
                      onChange={(event) => update("role", event.target.value)}>
                      <MenuItem value="">{copy.noRole}</MenuItem>
                      <MenuItem value="partner">{copy.roles.partner}</MenuItem>
                      <MenuItem value="designatedPartner">{copy.roles.designatedPartner}</MenuItem>
                    </MKInput>
                    <Fields definitions={partnerFields} saved={partner.fields} edits={values}
                      suggestions={choices} disabled={disabled} onEdit={update} onUndo={undoSuggestion} />
                    {panValue ? (
                      <MKBox mt={2}>
                        <MKInput fullWidth label={panField.label} value={panValue} disabled
                          autoComplete="off"
                          helperText={choices.panNumber ? copy.selectedSuggestion :
                            partner.fields.panNumber?.source === "confirmed"
                              ? copy.confirmedSuggestion : copy.tentative} />
                        {choices.panNumber && (
                          <MKButton type="button" color="info" variant="text" size="small"
                            disabled={disabled}
                            aria-label={`${copy.undoSuggestion}: ${panField.label}`}
                            onClick={() => undoSuggestion(panField.key)}>
                            {copy.undoSuggestion}
                          </MKButton>
                        )}
                      </MKBox>
                    ) : (
                      <MKTypography variant="body2" mt={2}>{copy.panFromDocument}</MKTypography>
                    )}
                    <MKBox mt={3}>
                      <MKTypography component="h4" variant="h6">{copy.documents}</MKTypography>
                      <MKTypography variant="body2" mb={1}>{copy.documentHelp}</MKTypography>
                      <Grid container spacing={2}>
                        {identitySlots.map((slot) => (
                          <Grid item xs={12} sm={6} key={slot.type}>
                            <IdentityUpload user={user} draftId={id} partnerId={partner.id}
                              document={slot} readOnly={readOnly}
                              savedPartner={savedPartner}
                              onBeforeUpload={() => ensurePartnerSaved(partner.id)}
                              coordinateUpload={(task) =>
                                coordinatorRef.current.runUpload(task)}
                              onActivityChange={onActivityChange} />
                          </Grid>
                        ))}
                      </Grid>
                    </MKBox>
                  </MKBox>
                  {reviewing && (
                    <IdentityReview user={user} draftId={id} partnerId={partner.id}
                      saved={partner.fields} manual={values} selected={choices} revision={draft.revision}
                      savedPartner={savedPartner}
                      disabled={disabled || needsReload} onSelect={selectSuggestion}
                      onUndo={undoSuggestion} onReload={reload} />
                  )}
                </MKBox>
              );
            })}
          </Stack>
          {!reviewing && (
            <MKButton type="button" color="info" variant="outlined" sx={{ mt: 2 }} disabled={disabled}
              onClick={() => setPartner({ id: crypto.randomUUID(), op: "add", fields: { role: "designatedPartner" } })}>
              {copy.add}
            </MKButton>
          )}
        </MKBox>
        <MKBox sx={{ borderTop: "1px solid", borderColor: "divider", pt: 2 }}>
          {error && <MKTypography color="error" variant="body2" role="alert">{error}</MKTypography>}
          {conflicts.length > 0 && (
            <MKBox role="alert">
              <MKTypography color="warning" variant="body2">{copy.conflictHeading}</MKTypography>
              <MKBox component="ul" sx={{ pl: 3, mt: 0 }}>
                {conflicts.map((conflict, index) => {
                  const partnerIndex = conflict.partnerId
                    ? partners.findIndex((partner) => partner.id === conflict.partnerId) : -1;
                  const label = conflict.kind === "remove"
                    ? copy.partner(Math.max(partnerIndex, 0))
                    : `${partnerIndex >= 0 ? `${copy.partner(partnerIndex)} — ` : ""}${
                        (partnerIndex >= 0 ? [...partnerFields, panField] : businessFields)
                          .find((field) => field.key === conflict.key)?.label ?? conflict.key}`;
                  return (
                    <MKTypography component="li" variant="body2" key={index}>
                      {conflict.kind === "remove" ? copy.conflictRemove(label)
                        : copy.conflictField(label, conflict.pendingValue, conflict.savedValue)}
                    </MKTypography>
                  );
                })}
              </MKBox>
            </MKBox>
          )}
          {submissionProblems && (
            <MKBox component="ul" sx={{ pl: 3, mt: 0 }}>
              {submissionProblems.needsDesignatedPartners && (
                <MKTypography component="li" variant="body2">{copy.submission.designatedPartners}</MKTypography>
              )}
              {missingBusiness.map(({ key, label }) => (
                <MKTypography component="li" variant="body2" key={key}>{label}</MKTypography>
              ))}
              {incompletePartners?.map(({ id, label }) => (
                <MKTypography component="li" variant="body2" key={id}>{label}</MKTypography>
              ))}
              {unknownProblems && (
                <MKTypography component="li" variant="body2">{copy.submission.unknownProblems}</MKTypography>
              )}
            </MKBox>
          )}
          <MKTypography variant="body2" role="status" mb={1}>
            {readOnly ? copy.closed : action === "load" ? copy.loading : action === "submit" ? copy.submission.submitting :
              message || (unsaved ? copy.unsaved : "")}
          </MKTypography>
          <Stack direction="row" flexWrap="wrap" gap={1}>
            <MKButton type="button" color="info" variant={reviewing ? "outlined" : "contained"}
              disabled={Boolean(action)} onClick={() => {
                setStep(reviewing ? "uploads" : "review");
                window.scrollTo(0, 0);
              }}>
              {reviewing ? copy.backToUploads : copy.nextToReview}
            </MKButton>
            <MKButton type="submit" color="info"
              disabled={disabled || !dirty || needsReload || saveBlockedByUploads(edits, uploads)}
              title={saveBlockedByUploads(edits, uploads) ? copy.uploadBlocksSave : undefined}>
              {action === "save" ? copy.saving : copy.save}
            </MKButton>
            <MKButton type="button" color="info" variant="outlined" disabled={Boolean(action)} onClick={reload}>
              {copy.refresh}
            </MKButton>
          </Stack>
        </MKBox>
        {reviewing && !readOnly && (
          <MKBox component="section" sx={{ borderTop: "1px solid", borderColor: "divider", pt: 2 }}>
            <MKTypography component="h2" variant="h5" mb={1}>{copy.submission.heading}</MKTypography>
            <MKTypography variant="body2" mb={2}>{copy.submission.savedOnly}</MKTypography>
            <MKTypography component="h3" variant="h6">{copy.submission.caHeading}</MKTypography>
            <MKBox component="ul" sx={{ pl: 3, mt: 0, mb: 2 }}>
              {copy.submission.caItems.map((item) => (
                <MKTypography component="li" variant="body2" key={item}>{item}</MKTypography>
              ))}
            </MKBox>
            {submitBlockedByUploads(uploads) && (
              <MKTypography variant="body2" color="warning" role="status" mb={1}>
                {copy.uploadBlocksSubmit}
              </MKTypography>
            )}
            <MKButton type="button" color="info"
              disabled={disabled || dirty || needsReload || submitBlockedByUploads(uploads)}
              onClick={() => setConfirming(true)}>
              {copy.submission.submit}
            </MKButton>
          </MKBox>
        )}
      </Stack>
      <Dialog open={confirming} onClose={() => setConfirming(false)} aria-labelledby={confirmationHeading}>
        <DialogTitle id={confirmationHeading}>{copy.submission.heading}</DialogTitle>
        <DialogContent><MKTypography variant="body2">{copy.submission.confirm}</MKTypography></DialogContent>
        <DialogActions>
          <MKButton type="button" color="info" variant="text" autoFocus
            onClick={() => setConfirming(false)}>{copy.submission.cancel}</MKButton>
          <MKButton type="button" color="info" onClick={submit}>{copy.submission.submit}</MKButton>
        </DialogActions>
      </Dialog>
    </MKBox>
  );
}
