import { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKTypography from "components/MKTypography";
import { isAuthError, listDrafts, LlpApiError } from "api/llpDraft";
import type { DraftSummary } from "api/llpDraft";
import { llpFormData } from "assets/data/LLPApplication";

const { copy } = llpFormData;

/**
 * Saved drafts for this account, loaded automatically on the homepage so
 * resuming never depends on a bookmarked link. Rendered only on the
 * homepage (no draft open), so returning from a draft remounts and
 * refetches. The manual link/ID form stays below it as a secondary path.
 */
export default function SavedDraftsList({ user, creating, onOpen }: {
  user: User;
  creating: boolean;
  onOpen: (draftId: string) => void;
}) {
  const [summaries, setSummaries] = useState<DraftSummary[]>();
  const [nextCursor, setNextCursor] = useState<string>();
  const [listError, setListError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [listNonce, setListNonce] = useState(0);
  useEffect(() => {
    let active = true;
    setSummaries(undefined);
    setNextCursor(undefined);
    setListError("");
    listDrafts(user).then(
      (page) => {
        if (!active) return;
        setSummaries(page.applications);
        setNextCursor(page.nextCursor);
      },
      (failure) => {
        if (!active) return;
        setSummaries([]);
        // The list endpoint answers 404 when unauthenticated (contract),
        // which maps to re-sign-in like 401/403 elsewhere.
        setListError(isAuthError(failure) ||
          (failure instanceof LlpApiError && failure.status === 404)
          ? copy.sessionExpired : copy.draftsFailed);
      },
    );
    return () => { active = false; };
  }, [listNonce, user]);

  async function loadMoreDrafts() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await listDrafts(user, { cursor: nextCursor });
      setSummaries((previous) => {
        const seen = new Set((previous ?? []).map((entry) => entry.id));
        return [...(previous ?? []),
          ...page.applications.filter((entry) => !seen.has(entry.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (failure) {
      setListError(isAuthError(failure) ||
        (failure instanceof LlpApiError && failure.status === 404)
        ? copy.sessionExpired : copy.draftsFailed);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <MKBox component="section" sx={{ width: "100%", maxWidth: 560 }}>
      <MKTypography component="h2" variant="h5" mb={1}>{copy.savedDrafts}</MKTypography>
      {summaries === undefined && (
        <MKTypography variant="body2" role="status">{copy.loadingDrafts}</MKTypography>
      )}
      {listError && (
        <Stack spacing={1} alignItems="flex-start">
          <MKTypography color="error" variant="body2" role="alert">{listError}</MKTypography>
          <MKButton color="info" variant="outlined" disabled={creating}
            onClick={() => setListNonce((nonce) => nonce + 1)}>
            {copy.retryDrafts}
          </MKButton>
        </Stack>
      )}
      {/* An empty page with a cursor is not "no drafts": revoked
          memberships are filtered server-side, so real drafts may sit
          behind the cursor. Only an empty page with no cursor is the
          no-drafts state, and Load more below renders whenever a
          cursor exists, independent of how many rows came back. */}
      {summaries !== undefined && !listError && summaries.length === 0 && !nextCursor && (
        <MKTypography variant="body2">{copy.noDrafts}</MKTypography>
      )}
      {summaries !== undefined && summaries.length > 0 && (
        <Stack spacing={1}>
          {summaries.map((summary) => (
            <Stack key={summary.id} direction="row" flexWrap="wrap" gap={1}
              alignItems="center" justifyContent="space-between"
              sx={{ border: "1px solid", borderColor: "divider", borderRadius: 2, p: 2 }}>
              <MKBox sx={{ minWidth: 0 }}>
                <MKTypography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                  {copy.draftStatuses[summary.status ?? ""] ?? summary.status ?? copy.draftStatuses.draft}
                  {" · "}{summary.id}
                </MKTypography>
                {summary.updatedAt && (
                  <MKTypography variant="body2">
                    {copy.lastUpdated(new Date(summary.updatedAt).toLocaleString())}
                  </MKTypography>
                )}
              </MKBox>
              <MKButton color="info" variant="outlined" disabled={creating}
                onClick={() => onOpen(summary.id)}>
                {copy.resumeDraft}
              </MKButton>
            </Stack>
          ))}
        </Stack>
      )}
      {summaries !== undefined && nextCursor && (
        <MKButton color="info" variant="text" disabled={creating || loadingMore}
          onClick={loadMoreDrafts}>
          {loadingMore ? copy.loadingDrafts : copy.loadMoreDrafts}
        </MKButton>
      )}
    </MKBox>
  );
}
