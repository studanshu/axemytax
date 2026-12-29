import { useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKTypography from "components/MKTypography";
import { getSlot, isAuthError, LlpApiError, llpSlotQueryKey, slotPollIntervalMs, uploadIdentity } from "api/llpDraft";
import type { PendingUpload } from "api/llpDraft";
import type { LlpSlot } from "assets/data/LLPApplication/types";
import { llpFormData } from "assets/data/LLPApplication";

const maxSize = 4 * 1024 * 1024;
const extensions: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
};
const allowedMime = new Set(Object.values(extensions));

export default function IdentityUpload({
  user, draftId, partnerId, document, readOnly, savedPartner, onBeforeUpload,
  coordinateUpload, onActivityChange,
}: {
  user: User;
  draftId: string;
  partnerId: string;
  document: LlpSlot;
  readOnly: boolean;
  /**
   * False for a just-added partner the backend does not know yet: the slot
   * still renders (choose/upload), but no status is fetched and the first
   * upload silently saves the partner first via onBeforeUpload.
   */
  savedPartner: boolean;
  /** Resolves false when the silent save failed; the upload then aborts. */
  onBeforeUpload: () => Promise<boolean>;
  /**
   * Runs the upload execution (sequence read + PUT) inside the editor's
   * shared save/upload coordination: it queues behind any save already
   * queued or running — including another partner's silent auto-save —
   * instead of PUTting mid-save, and a later save queues behind it.
   */
  coordinateUpload: <T>(task: () => Promise<T>) => Promise<T>;
  /** Lifts preparing/in-flight/unresolved upload state to the editor registry (B2). */
  onActivityChange: (
    key: string,
    activity: "preparing" | "uploading" | "unresolved" | undefined,
  ) => void;
}) {
  const { copy } = llpFormData;
  const queryClient = useQueryClient();
  const { type, label } = document;
  const slot = { draftId, partnerId, type };
  const queryKey = llpSlotQueryKey(user.uid, slot);
  const maskedSlot = type === "masked-aadhaar";
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [selection, setSelection] = useState<{ file: File; mime: string }>();
  const [pending, setPending] = useState<PendingUpload>();
  const [uploading, setUploading] = useState(false);
  const [preparing, setPreparing] = useState(false);
  // Synchronous guard: state alone cannot stop a same-tick double click
  // from starting two sends (two silent saves join the gate, but two PUTs
  // for one slot must never race).
  const sendingRef = useRef(false);
  const [error, setError] = useState("");
  const status = useQuery({
    queryKey,
    queryFn: ({ signal }) => getSlot(user, slot, signal),
    enabled: savedPartner && !uploading,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    // Poll while active or after a transient failure, with bounded backoff
    // and 429/Retry-After honoured; no fixed window strands slow jobs (B4).
    refetchInterval: (query) => slotPollIntervalMs({
      status: query.state.data?.status,
      failureCount: query.state.fetchFailureCount,
      errorStatus: query.state.error instanceof LlpApiError ? query.state.error.status : undefined,
      retryAfter: query.state.error instanceof LlpApiError
        ? query.state.error.retryAfterSeconds : undefined,
      attempts: query.state.dataUpdateCount + query.state.fetchFailureCount,
    }),
  });
  const current = status.data;
  const accepted = pending?.id === current?.jobId;
  const retry = pending && !accepted && current?.sequence === pending.sequence ? pending : undefined;
  const unresolved = Boolean(pending && !accepted && (retry || !current));
  const activityKey = `${partnerId}:${type}`;
  useEffect(() => {
    onActivityChange(activityKey,
      uploading ? "uploading" : preparing ? "preparing" : unresolved ? "unresolved" : undefined);
  }, [activityKey, onActivityChange, preparing, uploading, unresolved]);
  useEffect(() => () => onActivityChange(activityKey, undefined), [activityKey, onActivityChange]);

  function choose(file: File | undefined) {
    setPending(undefined);
    setConfirmed(false);
    setError("");
    setSelection(undefined);
    if (!file) return;
    const mime = file.type && file.type !== "application/octet-stream"
      ? file.type
      : extensions[file.name.split(".").pop()?.toLowerCase() ?? ""];
    if (!allowedMime.has(mime) || file.size === 0 || file.size > maxSize) {
      setError(copy.wrongFile);
      return;
    }
    setSelection({ file, mime });
  }

  async function send() {
    if (sendingRef.current || uploading || preparing || readOnly || (maskedSlot && !confirmed)) return;
    if (savedPartner && (!current || status.isError)) return;
    if (!retry && !selection) return;
    sendingRef.current = true;
    setError("");
    // Register preparation in the editor registry synchronously, before
    // any await: navigation/removal/submission/manual-save guards must
    // see this upload from the click, through the silent save (which
    // clears the pending edits that were the only other unsaved-work
    // signal), until the PUT takes over as "uploading".
    onActivityChange(activityKey, "preparing");
    setPreparing(true);
    try {
      // First upload for an unsaved partner: silently save the partner
      // (the editor surfaces any save error) before touching the slot.
      // The chosen file is kept on failure so the same upload can be
      // retried. Preparation itself holds no upload coordination, so
      // the silent save can run; execution below queues behind any
      // other save still in flight.
      if (!(await onBeforeUpload())) {
        setError(copy.autoSaveFailed);
        return;
      }
      await coordinateUpload(async () => {
        // Read the slot sequence the backend now holds (an unsaved
        // partner had no status to read) inside the coordination, so
        // no save can interleave between the sequence read and the PUT.
        let slotStatus = current;
        if (!slotStatus) {
          try {
            slotStatus = await getSlot(user, slot);
            queryClient.setQueryData(queryKey, slotStatus);
          } catch (failure) {
            setError(isAuthError(failure) ? copy.sessionExpired : copy.autoSaveFailed);
            return;
          }
        }
        const upload = retry ?? (selection && {
          ...selection,
          id: crypto.randomUUID(),
          sequence: slotStatus.sequence,
          aadhaarMasked: maskedSlot && confirmed,
        });
        if (!upload) return;
        setUploading(true);
        setPreparing(false);
        setPending(upload);
        setSelection(undefined);
        setError("");
        try {
          await queryClient.cancelQueries({ queryKey, exact: true });
          const receipt = await uploadIdentity(user, slot, upload);
          queryClient.setQueryData(queryKey, receipt);
          setPending(undefined);
          setConfirmed(false);
        } catch (failure) {
          if (failure instanceof LlpApiError && failure.status >= 400 && failure.status < 500 &&
              failure.status !== 408 && failure.status !== 429) {
            setError(isAuthError(failure) ? copy.sessionExpired
              : copy.uploadErrors[failure.code] ?? copy.processingFailed);
            setPending(undefined);
            if (failure.status === 409) {
              await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
              await status.refetch();
            }
          } else {
            await status.refetch();
          }
        } finally {
          setUploading(false);
        }
      });
    } catch (failure) {
      setError(isAuthError(failure) ? copy.sessionExpired : copy.autoSaveFailed);
    } finally {
      setPreparing(false);
      sendingRef.current = false;
    }
  }

  const fileName = selection?.file.name ?? (unresolved ? pending?.file.name : undefined);
  return (
    <MKBox sx={{ border: "1px solid", borderColor: "divider", borderRadius: 2, p: 2 }}>
      <MKTypography component="h4" variant="h6">{label}</MKTypography>
      <MKTypography variant="body2" role="status">
        {uploading || preparing ? copy.uploading :
          !savedPartner ? copy.slots.empty :
          status.isError && !current ? (isAuthError(status.error) ? copy.sessionExpired : copy.statusFailed) :
          current ? copy.slots[current.status] ?? copy.unknownStatus : copy.loading}
      </MKTypography>
      {status.isError && current && (
        <MKTypography variant="body2" color="warning" role="status">
          {isAuthError(status.error) ? copy.sessionExpired : copy.statusStale}
        </MKTypography>
      )}
      {current?.status === "failed" && (
        <MKTypography variant="body2" color="error">
          {copy.uploadErrors[current.reason ?? ""] ?? copy.processingFailed}
        </MKTypography>
      )}
      {!readOnly && (
        <>
          <input ref={fileInput} type="file" hidden
            accept=".pdf,.jpeg,.jpg,.png,application/pdf,image/jpeg,image/png"
            onChange={(event) => {
              choose(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }} />
          <MKButton color="info" type="button" variant="text" disabled={uploading || preparing}
            onClick={() => fileInput.current?.click()}
            aria-label={`${unresolved ? copy.chooseAgain : copy.choose}: ${label}`}>
            {unresolved ? copy.chooseAgain : copy.choose}
          </MKButton>
          {fileName && (
            <MKTypography variant="body2" sx={{ overflowWrap: "anywhere" }}>{fileName}</MKTypography>
          )}
          {maskedSlot && (selection || unresolved) && (
            <FormControlLabel
              control={<Checkbox checked={confirmed} disabled={uploading || preparing}
                onChange={(event) => setConfirmed(event.target.checked)} />}
              label={copy.mask}
            />
          )}
        </>
      )}
      {(error || (unresolved && !uploading)) && (
        <MKTypography variant="body2" color="error" role="alert">
          {error || copy.uploadFailed}
        </MKTypography>
      )}
      <Stack direction="row" flexWrap="wrap" gap={1} mt={1}>
        {!readOnly && (
          <MKButton color="info" type="button" onClick={send}
            disabled={uploading || preparing ||
              (savedPartner && (!current || status.isError)) ||
              (!selection && !retry) || (maskedSlot && !confirmed)}>
            {retry ? copy.retryUpload : copy.upload}
          </MKButton>
        )}
        <MKButton color="info" type="button" variant="text"
          disabled={uploading || preparing || !savedPartner || status.isFetching}
          onClick={() => {
            void status.refetch();
          }}>
          {copy.refreshStatus}
        </MKButton>
      </Stack>
    </MKBox>
  );
}
