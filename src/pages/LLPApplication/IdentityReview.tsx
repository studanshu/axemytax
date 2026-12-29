import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKTypography from "components/MKTypography";
import type { FieldRecords, IdentityChoice, IdentityChoices, SlotStatus, SlotType } from "api/llpDraft";
import { llpFormData } from "assets/data/LLPApplication";

export type ReviewControls = {
  saved: FieldRecords;
  selected: IdentityChoices;
  revision: number;
  disabled: boolean;
  onSelect: (key: string, choice: IdentityChoice) => void;
  onUndo: (key: string) => void;
  onReload: () => void;
};

export default function IdentityReview({ status, type, controls }: {
  status: SlotStatus;
  type: SlotType;
  controls: ReviewControls;
}) {
  const { copy, partnerFields } = llpFormData;
  const { saved, selected, revision, disabled, onSelect, onUndo, onReload } = controls;
  const { jobId, sequence, applicationRevision, suggestions } = status;
  if (!jobId || !suggestions?.length) {
    return <MKTypography variant="body2">{copy.noSuggestions}</MKTypography>;
  }
  const stale = applicationRevision !== undefined && applicationRevision > revision;

  return (
    <Stack spacing={1.5} mt={1}>
      {stale && (
        <MKBox>
          <MKTypography variant="body2" color="warning">{copy.reviewReload}</MKTypography>
          <MKButton type="button" color="info" variant="text" size="small" onClick={onReload} disabled={disabled}>
            {copy.refresh}
          </MKButton>
        </MKBox>
      )}
      {suggestions.map(({ key, value, decision, page }) => {
        const record = saved[key];
        const pending = selected[key];
        const chosen = pending?.type === type && pending.jobId === jobId && pending.sequence === sequence;
        const confirmed = record?.source === "confirmed" && record.value === value &&
          record.provenance?.jobId === jobId && record.provenance?.type === type;
        const conflict = record?.source === "extractionConflict" ||
          (stale && decision === "conflict");
        const fieldLabel = partnerFields.find((field) => field.key === key)?.label;
        return (
          <MKBox key={key} sx={{ borderTop: "1px solid", borderColor: "divider", pt: 1 }}>
            <MKTypography variant="caption" fontWeight="bold">{fieldLabel}</MKTypography>
            <MKTypography variant="body2" sx={{ overflowWrap: "anywhere" }}>{value}</MKTypography>
            {page && <MKTypography variant="caption">{copy.documentPage(page)}</MKTypography>}
            {record?.value && record.value !== value && (
              <MKTypography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                {copy.savedValue(record.value)}
              </MKTypography>
            )}
            {(conflict || copy.reviewNotes[decision]) && (
              <MKTypography variant="body2" color="warning">
                {conflict ? copy.conflictingSuggestion : copy.reviewNotes[decision]}
              </MKTypography>
            )}
            {chosen || confirmed ? (
              <MKTypography variant="body2" color="success">
                {chosen ? copy.selectedSuggestion : copy.confirmedSuggestion}
              </MKTypography>
            ) : null}
            {chosen ? (
              <MKButton type="button" color="info" variant="text" size="small"
                disabled={disabled} onClick={() => onUndo(key)}>
                {copy.undoSuggestion}
              </MKButton>
            ) : !confirmed && (
              <MKButton type="button" color="info" variant="outlined" size="small"
                aria-label={`${copy.useSuggestion}: ${fieldLabel}`}
                disabled={disabled || stale} onClick={() => onSelect(key, { type, jobId, sequence, value })}>
                {copy.useSuggestion}
              </MKButton>
            )}
          </MKBox>
        );
      })}
    </Stack>
  );
}
