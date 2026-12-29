import { useEffect, useId, useState } from "react";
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
import { getDraft, LlpApiError, saveDraft, submitDraft } from "api/llpDraft";
import type { Draft, DraftEdits, FieldEdits, FieldRecords, IdentityChoice, IdentityChoices, PartnerEdit, SubmissionProblems } from "api/llpDraft";
import { emptyEdits, hasEdits, rebaseEdits } from "api/llpDraftEdits";
import IdentityUpload from "pages/LLPApplication/IdentityUpload";
import IdentityReview from "pages/LLPApplication/IdentityReview";

const { copy, businessFields, partnerFields, identitySlots } = llpFormData;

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

export default function DraftEditor({ user, id, onClose, onSignOut }: {
  user: User;
  id: string;
  onClose: () => void;
  onSignOut: () => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>();
  const [step, setStep] = useState<"uploads" | "review">("uploads");
  const reviewing = step === "review";
  const stepHeading = useId();
  const confirmationHeading = useId();

  useEffect(() => {
    document.getElementById(stepHeading)?.focus({ preventScroll: true });
  }, [step, stepHeading, draft?.status]);
  const [edits, setEdits] = useState<DraftEdits>(emptyEdits);
  const [action, setAction] = useState<"load" | "save" | "submit">();
  const [confirming, setConfirming] = useState(false);
  const [submissionProblems, setSubmissionProblems] = useState<SubmissionProblems>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [needsReload, setNeedsReload] = useState(false);
  const dirty = hasEdits(edits);

  useEffect(() => {
    let active = true;
    setAction("load");
    setError("");
    getDraft(user, id).then(
      (data) => { if (active) setDraft(data); },
      (failure) => {
        if (active) setError(failure instanceof LlpApiError && failure.status === 404
          ? copy.denied : copy.loadFailed);
      },
    ).finally(() => { if (active) setAction(undefined); });
    return () => { active = false; };
  }, [id, user]);

  useEffect(() => {
    if (!dirty) return undefined;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  function leave(callback: () => void) {
    if (!dirty || window.confirm(copy.leaveDraft)) callback();
  }

  async function reload() {
    setAction("load");
    setMessage("");
    setError("");
    setSubmissionProblems(undefined);
    try {
      const latest = await getDraft(user, id);
      if (latest.status === "submitted") {
        setDraft(latest);
        setEdits(emptyEdits());
        setNeedsReload(false);
        return;
      }
      const rebased = rebaseEdits(latest, edits);
      setDraft(latest);
      setEdits(rebased.edits);
      setError(rebased.unavailable ? copy.unavailablePartner : "");
      await queryClient.invalidateQueries({ queryKey: ["llp-slot", user.uid, id] });
      setNeedsReload(false);
      setMessage(rebased.reviewAgain ? copy.reviewAgain : copy.refreshed);
    } catch (failure) {
      const denied = failure instanceof LlpApiError && failure.status === 404;
      if (denied) setDraft(undefined);
      setError(denied ? copy.denied : copy.loadFailed);
    } finally {
      setAction(undefined);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || draft.status !== "draft" || action || !dirty || needsReload) return;
    if (edits.partners.length > 50) {
      setError(copy.patchTooLarge);
      return;
    }
    const invalidCapital = [
      edits.fields.totalCapitalContribution,
      ...edits.partners.flatMap((partner) => partner.op === "remove" ? [] : [partner.fields.capitalContribution]),
    ].some((value) => Boolean(value?.trim()) && !/^\d{1,15}(\.\d{1,2})?$/.test(value!.trim()));
    if (invalidCapital) {
      setError(copy.capitalFormat);
      return;
    }

    setAction("save");
    setMessage("");
    setError("");
    setSubmissionProblems(undefined);
    let saved = false;
    try {
      await saveDraft(user, draft, edits);
      saved = true;
      setDraft(await getDraft(user, id));
      setEdits(emptyEdits());
      setMessage(copy.saved);
    } catch (failure) {
      const code = failure instanceof LlpApiError ? failure.code : "";
      const rejected = code === "invalid_draft_patch" || code === "draft_patch_too_large";
      const missing = failure instanceof LlpApiError && failure.status === 404;
      if (saved && missing) setDraft(undefined);
      setNeedsReload(!rejected);
      setError(
        code === "draft_patch_too_large" ? copy.patchTooLarge :
        rejected ? copy.invalidPatch :
        failure instanceof LlpApiError && failure.status === 409 ? copy.saveConflict :
        missing ? (saved ? copy.denied : copy.saveConflict) : copy.saveFailed
      );
    } finally {
      setAction(undefined);
    }
  }

  async function submit() {
    setConfirming(false);
    if (!draft || draft.status !== "draft" || action || dirty || needsReload) return;
    setAction("submit");
    setMessage("");
    setError("");
    setSubmissionProblems(undefined);
    try {
      const receipt = await submitDraft(user, draft);
      setDraft({ ...draft, ...receipt });
    } catch (failure) {
      const apiError = failure instanceof LlpApiError ? failure : undefined;
      if (apiError?.code === "submission_incomplete") {
        setSubmissionProblems(apiError.submissionProblems);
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
    <Stack direction="row" flexWrap="wrap" gap={1}>
      <MKButton type="button" color="info" variant="text" disabled={Boolean(action)}
        onClick={() => leave(onClose)}>{copy.close}</MKButton>
      <MKButton type="button" color="info" variant="text" disabled={Boolean(action)}
        onClick={() => leave(onSignOut)}>{copy.signOut}</MKButton>
    </Stack>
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
  const partners: { id: string; fields: FieldRecords }[] = [
    ...draft.partners.filter((partner) => pending.get(partner.id)?.op !== "remove"),
    ...edits.partners.flatMap((change) => change.op === "add" ? [{ id: change.id, fields: {} }] : []),
  ];
  const missingBusiness = businessFields.filter(({ key }) => submissionProblems?.missingFields.includes(key));
  const incompletePartners = submissionProblems?.incompletePartners.flatMap(({ id, missingFields }) => {
    const index = partners.findIndex((partner) => partner.id === id);
    const labels = partnerFields.filter(({ key }) => missingFields.includes(key)).map(({ label }) => label);
    if (missingFields.includes("role")) labels.unshift(copy.role);
    return index < 0 ? [] : [{ id, label: `${copy.partner(index)} — ${labels.join(", ")}` }];
  });

  function canUpload(partner: { id: string; fields: FieldRecords }) {
    const change = pending.get(partner.id);
    return partner.fields.role?.value === "designatedPartner" &&
      (change?.op !== "edit" || (change.fields.role ?? "designatedPartner") === "designatedPartner");
  }

  return (
    <MKBox component="form" onSubmit={save}>
      {controls}
      <MKTypography variant="body2" mb={2}>{copy.resume}</MKTypography>
      <MKTypography id={stepHeading} tabIndex={-1} component="h2" variant="h4" mt={2} mb={1}>
        {reviewing ? copy.reviewStep : copy.uploadStep}
      </MKTypography>
      {reviewing && <MKTypography variant="body2" mb={2}>{copy.reviewInstructions}</MKTypography>}
      {reviewing && !partners.some(canUpload) && (
        <MKTypography variant="body2" mb={2}>{copy.reviewUnavailable}</MKTypography>
      )}
      <Stack spacing={3}>
        <MKBox hidden={reviewing} component="section" sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: { xs: 2, md: 3 } }}>
          <MKTypography component="h2" variant="h4" mb={1}>{copy.business}</MKTypography>
          <Fields definitions={businessFields} saved={draft.fields} edits={edits.fields} disabled={disabled}
            onEdit={(key, value) => {
              setEdits((previous) => ({ ...previous, fields: { ...previous.fields, [key]: value } }));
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
              const hasSlots = canUpload(partner);
              function update(key: string, value: string) {
                const fields = { ...values, [key]: value };
                if (change?.op === "add") {
                  setPartner({ id: partner.id, op: "add", fields });
                  return;
                }
                const next = key === "role" && value !== "designatedPartner" ? {} : { ...choices };
                delete next[key];
                setPartner({ id: partner.id, op: "edit", fields, identityAcceptances: next });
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
                <MKBox key={partner.id} hidden={reviewing && !hasSlots} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: { xs: 2, md: 3 } }}>
                  <Stack direction="row" justifyContent="space-between" alignItems="center" mb={1}>
                    <MKTypography component="h3" variant="h5">{copy.partner(index)}</MKTypography>
                    {!reviewing && (
                      <MKButton type="button" variant="text" color="error" disabled={disabled}
                        onClick={() => change?.op === "add" ? clearPartner(partner.id) : setPartner({ id: partner.id, op: "remove" })}>
                        {copy.remove}
                      </MKButton>
                    )}
                  </Stack>
                  <MKBox hidden={reviewing}>
                    <MKInput fullWidth select
                      sx={{ mb: 2, "& .MuiSelect-select": { minHeight: 52 } }}
                      label={copy.role} value={role}
                      InputLabelProps={{ shrink: true }}
                      disabled={disabled} onChange={(event) => update("role", event.target.value)}>
                      <MenuItem value="">{copy.noRole}</MenuItem>
                      <MenuItem value="partner">{copy.roles.partner}</MenuItem>
                      <MenuItem value="designatedPartner">{copy.roles.designatedPartner}</MenuItem>
                    </MKInput>
                    <Fields definitions={partnerFields} saved={partner.fields} edits={values}
                      suggestions={choices} disabled={disabled} onEdit={update} onUndo={undoSuggestion} />
                    {hasSlots && (
                      <MKBox mt={3}>
                        <MKTypography component="h4" variant="h6">{copy.documents}</MKTypography>
                        <MKTypography variant="body2" mb={1}>{copy.documentHelp}</MKTypography>
                        <Grid container spacing={2}>
                          {identitySlots.map((slot) => (
                            <Grid item xs={12} sm={6} key={slot.type}>
                              <IdentityUpload user={user} draftId={id} partnerId={partner.id}
                                document={slot} readOnly={readOnly} />
                            </Grid>
                          ))}
                        </Grid>
                      </MKBox>
                    )}
                  </MKBox>
                  {reviewing && hasSlots && (
                    <IdentityReview user={user} draftId={id} partnerId={partner.id}
                      saved={partner.fields} manual={values} selected={choices} revision={draft.revision}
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
            </MKBox>
          )}
          <MKTypography variant="body2" role="status" mb={1}>
            {readOnly ? copy.closed : action === "load" ? copy.loading : action === "submit" ? copy.submission.submitting :
              message || (dirty ? copy.unsaved : "")}
          </MKTypography>
          <Stack direction="row" flexWrap="wrap" gap={1}>
            <MKButton type="button" color="info" variant={reviewing ? "outlined" : "contained"}
              disabled={Boolean(action)} onClick={() => {
                setStep(reviewing ? "uploads" : "review");
                window.scrollTo(0, 0);
              }}>
              {reviewing ? copy.backToUploads : copy.nextToReview}
            </MKButton>
            <MKButton type="submit" color="info" disabled={disabled || !dirty || needsReload}>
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
            <MKButton type="button" color="info" disabled={disabled || dirty || needsReload}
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
