import { useId } from "react";
import { useQueries } from "@tanstack/react-query";
import type { User } from "firebase/auth";
import FormControlLabel from "@mui/material/FormControlLabel";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKTypography from "components/MKTypography";
import { activeSlotStatuses, getSlot, isAuthError, LlpApiError, llpSlotQueryKey, slotPollIntervalMs } from "api/llpDraft";
import type { FieldEdits, FieldRecords, IdentityChoice, IdentityChoices } from "api/llpDraft";
import { llpFormData } from "assets/data/LLPApplication";

const { copy, partnerReviewFields, identitySlots } = llpFormData;

export default function IdentityReview({
  user, draftId, partnerId, saved, manual, selected, revision, savedPartner,
  disabled, onSelect, onUndo, onReload,
}: {
  user: User;
  draftId: string;
  partnerId: string;
  saved: FieldRecords;
  /** False for a just-added partner: no slots exist to review yet. */
  savedPartner: boolean;
  manual: FieldEdits;
  selected: IdentityChoices;
  revision: number;
  disabled: boolean;
  onSelect: (key: string, choice: IdentityChoice) => void;
  onUndo: (key: string) => void;
  onReload: () => void;
}) {
  const fieldId = useId();
  const queries = useQueries({
    queries: identitySlots.map(({ type }) => {
      const slot = { draftId, partnerId, type };
      return {
        queryKey: llpSlotQueryKey(user.uid, slot),
        queryFn: ({ signal }: { signal: AbortSignal }) => getSlot(user, slot, signal),
        enabled: savedPartner,
        // Review polls like uploads (B4): a document finishing or a transient
        // failure must not strand this screen on stale suggestions.
        gcTime: 0,
        retry: false,
        refetchOnWindowFocus: false,
        refetchInterval: (query: { state: {
          data?: { status: string }; fetchFailureCount: number;
          error: unknown; dataUpdateCount: number;
        } }) => slotPollIntervalMs({
          status: query.state.data?.status,
          failureCount: query.state.fetchFailureCount,
          errorStatus: query.state.error instanceof LlpApiError ? query.state.error.status : undefined,
          retryAfter: query.state.error instanceof LlpApiError
            ? query.state.error.retryAfterSeconds : undefined,
          attempts: query.state.dataUpdateCount + query.state.fetchFailureCount,
        }),
      };
    }),
  });
  const statuses = queries.map((query) => query.data);
  const stale = statuses.some((status) => status?.status === "review" &&
    (status.applicationRevision ?? revision) > revision);
  const loading = queries.some((query) => query.isPending && query.isFetching);
  const processing = statuses.some((status) => activeSlotStatuses.has(status?.status ?? ""));
  const rows = partnerReviewFields.flatMap(({ key, label }) => {
    const options = identitySlots.flatMap(({ type, label: document }, index) => {
      const status = statuses[index];
      const item = status?.suggestions?.find((suggestion) => suggestion.key === key);
      return item && status?.jobId && status.status === "review"
        ? [{ ...item, type, document, jobId: status.jobId, sequence: status.sequence }]
        : [];
    });
    return options.length || selected[key] ? [{ key, label, options }] : [];
  });

  if (!savedPartner) {
    return <MKTypography variant="body2">{copy.reviewNoDocuments}</MKTypography>;
  }

  return (
    <Stack spacing={2}>
      {stale && (
        <MKBox>
          <MKTypography variant="body2" color="warning">{copy.reviewReload}</MKTypography>
          <MKButton type="button" color="info" variant="text" size="small" onClick={onReload} disabled={disabled}>
            {copy.refresh}
          </MKButton>
        </MKBox>
      )}
      {loading && <MKTypography variant="body2" role="status">{copy.loading}</MKTypography>}
      {processing && <MKTypography variant="body2" role="status">{copy.reviewProcessing}</MKTypography>}
      {queries.some((query) => query.isError) && (
        <MKBox>
          <MKTypography variant="body2" color="error" role="status">
            {queries.some((query) => isAuthError(query.error)) ? copy.sessionExpired
              : queries.some((query) => query.data) ? copy.statusStale : copy.statusFailed}
          </MKTypography>
          <MKButton type="button" color="info" variant="text" size="small"
            disabled={queries.some((query) => query.isFetching)}
            onClick={() => queries.forEach((query) => { void query.refetch(); })}>
            {copy.refreshStatus}
          </MKButton>
        </MKBox>
      )}
      {!queries.some((query) => query.isError) && processing && (
        <MKButton type="button" color="info" variant="text" size="small"
          disabled={queries.some((query) => query.isFetching)}
          onClick={() => queries.forEach((query) => { void query.refetch(); })}>
          {copy.refreshStatus}
        </MKButton>
      )}
      {!rows.length && !processing && !loading && <MKTypography variant="body2">{copy.noSuggestions}</MKTypography>}
      {rows.map(({ key, label, options }) => {
        const pending = selected[key];
        const current = manual[key] ?? saved[key]?.value;
        const chosen = options.find((option) => option.type === pending?.type &&
          option.jobId === pending.jobId && option.sequence === pending.sequence);
        const missing = pending && !chosen;
        const conflict = new Set(options.map(({ value }) => value)).size > 1;
        const labelId = `${fieldId}-${key}`;
        return (
          <MKBox key={key} sx={{ borderTop: "1px solid", borderColor: "divider", pt: 1.5 }}>
            <MKTypography id={labelId} component="h4" variant="h6">{label}</MKTypography>
            {conflict && (
              <MKTypography variant="body2" color="warning">{copy.conflictingSuggestion}</MKTypography>
            )}
            {missing && (
              <MKTypography variant="body2" color="warning">{copy.changedSelection}</MKTypography>
            )}
            <RadioGroup
              aria-labelledby={labelId}
              name={labelId}
              value={chosen?.type ?? (missing ? "" : "current")}
              onChange={(_, value) => {
                if (value === "current") onUndo(key);
                else {
                  const option = options.find(({ type }) => type === value);
                  if (option) {
                    const { type, jobId, sequence, value: choiceValue } = option;
                    onSelect(key, { type, jobId, sequence, value: choiceValue });
                  }
                }
              }}
            >
              <FormControlLabel value="current" disabled={disabled} control={<Radio />}
                label={current ? copy.reviewSavedValue(current) : copy.leaveBlank} />
              {options.map((option) => (
                <FormControlLabel key={option.type} value={option.type} disabled={disabled || stale || queries.some((query) => query.isError)}
                  control={<Radio />}
                  label={(
                    <MKBox py={0.5} sx={{ overflowWrap: "anywhere" }}>
                      <MKTypography variant="body2">{copy.reviewOption(option.document, option.value)}</MKTypography>
                      {option.page && <MKTypography variant="caption">{copy.documentPage(option.page)}</MKTypography>}
                      {copy.reviewNotes[option.decision] && (
                        <MKTypography variant="body2" color="warning">{copy.reviewNotes[option.decision]}</MKTypography>
                      )}
                    </MKBox>
                  )}
                />
              ))}
            </RadioGroup>
            {chosen && <MKTypography variant="body2" color="success">{copy.selectedSuggestion}</MKTypography>}
          </MKBox>
        );
      })}
    </Stack>
  );
}
