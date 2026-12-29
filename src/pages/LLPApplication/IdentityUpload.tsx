import { useRef, useState } from "react";
import type { User } from "firebase/auth";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKTypography from "components/MKTypography";
import { getSlot, LlpApiError, uploadIdentity } from "api/llpDraft";
import type { PendingUpload } from "api/llpDraft";
import type { LlpSlot } from "assets/data/LLPApplication/types";
import { llpFormData } from "assets/data/LLPApplication";

import IdentityReview from "pages/LLPApplication/IdentityReview";
import type { ReviewControls } from "pages/LLPApplication/IdentityReview";

const activeStatuses = new Set(["queued", "uploaded", "processing", "awaiting-agent"]);
const maxSize = 4 * 1024 * 1024;
const pollWindow = 10 * 60_000;
const extensions: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
};
const allowedMime = new Set(Object.values(extensions));

export default function IdentityUpload({
  user, draftId, partnerId, document, readOnly, review,
}: {
  user: User;
  draftId: string;
  partnerId: string;
  document: LlpSlot;
  readOnly: boolean;
  review: ReviewControls;
}) {
  const { copy } = llpFormData;
  const queryClient = useQueryClient();
  const { type, label } = document;
  const slot = { draftId, partnerId, type };
  const queryKey = ["llp-slot", user.uid, draftId, partnerId, type];
  const maskedSlot = type === "masked-aadhaar";
  const [watchUntil, setWatchUntil] = useState(() => Date.now() + pollWindow);
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [selection, setSelection] = useState<{ file: File; mime: string }>();
  const [pending, setPending] = useState<PendingUpload>();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const status = useQuery({
    queryKey,
    queryFn: ({ signal }) => getSlot(user, slot, signal),
    enabled: !uploading,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => query.state.status === "success" &&
      Date.now() < watchUntil &&
      activeStatuses.has(query.state.data?.status ?? "") ? 5_000 : false,
  });
  const current = status.data;
  const accepted = pending?.id === current?.jobId;
  const retry = pending && !accepted && current?.sequence === pending.sequence ? pending : undefined;
  const unresolved = Boolean(pending && !accepted && (retry || !current));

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
    if (uploading || !current || status.isError || readOnly || (maskedSlot && !confirmed)) return;
    const upload = retry ?? (selection && {
      ...selection,
      id: crypto.randomUUID(),
      sequence: current.sequence,
      aadhaarMasked: maskedSlot && confirmed,
    });
    if (!upload) return;

    setUploading(true);
    setWatchUntil(Date.now() + pollWindow);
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
        setError(copy.uploadErrors[failure.code] ?? copy.processingFailed);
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
  }

  const fileName = selection?.file.name ?? (unresolved ? pending?.file.name : undefined);
  return (
    <MKBox sx={{ border: "1px solid", borderColor: "divider", borderRadius: 2, p: 2 }}>
      <MKTypography component="h4" variant="h6">{label}</MKTypography>
      <MKTypography variant="body2" role="status">
        {uploading ? copy.uploading : status.isError ? copy.statusFailed :
          current ? copy.slots[current.status] ?? copy.unknownStatus : copy.loading}
      </MKTypography>
      {current?.status === "failed" && (
        <MKTypography variant="body2" color="error">
          {copy.uploadErrors[current.reason ?? ""] ?? copy.processingFailed}
        </MKTypography>
      )}
      {current?.status === "review" && !status.isError && !uploading && (
        <IdentityReview type={type} status={current} controls={review} />
      )}
      {!readOnly && (
        <>
          <input ref={fileInput} type="file" hidden
            accept=".pdf,.jpeg,.jpg,.png,application/pdf,image/jpeg,image/png"
            onChange={(event) => {
              choose(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }} />
          <MKButton color="info" type="button" variant="text" disabled={uploading}
            onClick={() => fileInput.current?.click()}
            aria-label={`${unresolved ? copy.chooseAgain : copy.choose}: ${label}`}>
            {unresolved ? copy.chooseAgain : copy.choose}
          </MKButton>
          {fileName && (
            <MKTypography variant="body2" sx={{ overflowWrap: "anywhere" }}>{fileName}</MKTypography>
          )}
          {maskedSlot && (selection || unresolved) && (
            <FormControlLabel
              control={<Checkbox checked={confirmed} disabled={uploading}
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
            disabled={uploading || !current || status.isError || (!selection && !retry) ||
              (maskedSlot && !confirmed)}>
            {retry ? copy.retryUpload : copy.upload}
          </MKButton>
        )}
        <MKButton color="info" type="button" variant="text"
          disabled={uploading || status.isFetching}
          onClick={() => {
            setWatchUntil(Date.now() + pollWindow);
            void status.refetch();
          }}>
          {copy.refreshStatus}
        </MKButton>
      </Stack>
    </MKBox>
  );
}
