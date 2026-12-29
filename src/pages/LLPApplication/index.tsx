import { Component, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, SetStateAction } from "react";
import type { FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { getApps, initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
import type { Auth, User } from "firebase/auth";
import Container from "@mui/material/Container";
import Stack from "@mui/material/Stack";
import MKBox from "components/MKBox";
import MKButton from "components/MKButton";
import MKInput from "components/MKInput";
import MKTypography from "components/MKTypography";
import DefaultFooter from "examples/Footers/DefaultFooter";
import footerRoutes from "footer.routes";
import TopLayout from "pages/utils/TopLayout";
import { llpFormData } from "assets/data/LLPApplication";
import { createDraft, draftIdPattern, isAuthError, listDrafts, LlpApiError } from "api/llpDraft";
import type { DraftSummary } from "api/llpDraft";
import { emptyEdits } from "api/llpDraftEdits";
import type { RetainedEdits } from "api/llpDraftEdits";
import { llpDraftPath } from "api/llpStaging";
import DraftEditor from "pages/LLPApplication/DraftEditor";

const { copy } = llpFormData;

const pendingDraftKey = (uid: string) => `llp:pending-draft:${uid}`;

/** The pending-create marker must not survive sign-out on a shared browser (M4). */
function clearPendingDraft(uid: string) {
  try {
    window.localStorage.removeItem(pendingDraftKey(uid));
  } catch {
    // Storage unavailable: nothing persisted to clear.
  }
}

/** A render fault shows a recoverable fallback instead of a white screen (M3). */
class DraftErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Stack spacing={2} alignItems="flex-start">
        <MKTypography color="error" variant="body2" role="alert">{copy.renderFailed}</MKTypography>
        <MKButton color="info" variant="outlined" onClick={() => window.location.reload()}>
          {copy.reloadPage}
        </MKButton>
      </Stack>
    );
  }
}

function getStagingAuth() {
  const apiKey = process.env.REACT_APP_LLP_FIREBASE_API_KEY;
  const appId = process.env.REACT_APP_LLP_FIREBASE_APP_ID;
  if (!apiKey || !appId) return undefined;
  const name = "axemytax-staging-llp";
  const app = getApps().find((entry) => entry.name === name) ?? initializeApp({
    projectId: "axemytax-staging",
    authDomain: "axemytax-staging.firebaseapp.com",
    apiKey,
    appId,
  }, name);
  return getAuth(app);
}

function Drafts({ user, auth, onSignOut }: { user: User; auth: Auth; onSignOut: () => void }) {
  const navigate = useNavigate();
  const { hash } = useLocation();
  const id = hash.slice(1);
  const [choice, setChoice] = useState("");
  const pendingKey = pendingDraftKey(user.uid);
  const [pendingId, setPendingId] = useState(() => {
    try {
      const stored = window.localStorage.getItem(pendingKey);
      if (stored && draftIdPattern.test(stored)) return stored;
    } catch {
      // The current tab can still retry when storage is unavailable.
    }
    return undefined;
  });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  // Saved drafts for this account, loaded automatically on the homepage
  // (no hash id) so resuming never depends on a bookmarked link. The
  // manual link/ID form below stays as a secondary path.
  const [summaries, setSummaries] = useState<DraftSummary[]>();
  const [nextCursor, setNextCursor] = useState<string>();
  const [listError, setListError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [listNonce, setListNonce] = useState(0);
  const onHomepage = !draftIdPattern.test(id);
  useEffect(() => {
    if (!onHomepage) return undefined;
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
  }, [listNonce, onHomepage, user]);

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
  // Edits live here, keyed by draft, so a hash flip away and back (guarded
  // below) restores them instead of losing them on editor unmount (B1).
  // Each record also carries the base draft the edits were made against, so
  // restoring them onto a freshly loaded revision runs the same three-way
  // conflict check as reload instead of pairing stale edits with a fresh
  // revision (B3). This state dies with the account (key=user.uid below),
  // so sign-out/in and account switches never resurrect retained edits.
  const [retainedById, setRetainedById] = useState<Record<string, RetainedEdits>>({});
  const unsavedRef = useRef(false);
  const leaveApprovedRef = useRef(false);
  const popStateAtRef = useRef(0);
  const previousHashRef = useRef(hash);
  const onUnsavedChange = useCallback((unsaved: boolean) => { unsavedRef.current = unsaved; }, []);
  // Stable per draft id: the editor's load effect depends on it, so a new
  // identity per render would refetch in a loop.
  const setRetained = useCallback((update: SetStateAction<RetainedEdits>) =>
    setRetainedById((previous) => ({
      ...previous,
      [id]: typeof update === "function"
        ? (update as (value: RetainedEdits) => RetainedEdits)(
            previous[id] ?? { edits: emptyEdits() })
        : update,
    })), [id]);
  const onLeaveApproved = useCallback(() => { leaveApprovedRef.current = true; }, []);
  useEffect(() => {
    function onPopState() { popStateAtRef.current = Date.now(); }
    function onHashChange() {
      const previous = previousHashRef.current;
      if (leaveApprovedRef.current) {
        leaveApprovedRef.current = false;
        previousHashRef.current = window.location.hash;
        return;
      }
      // Back/Forward is already guarded by the editor's sentinel entry.
      if (Date.now() - popStateAtRef.current < 100) {
        previousHashRef.current = window.location.hash;
        return;
      }
      if (unsavedRef.current && window.location.hash !== previous &&
          draftIdPattern.test(previous.slice(1)) &&
          !window.confirm(copy.leaveDraft)) {
        window.location.hash = previous;
        return;
      }
      previousHashRef.current = window.location.hash;
    }
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  const open = (draftId: string) => navigate(`${llpDraftPath}#${draftId}`);

  async function start() {
    if (creating) return;
    const requestedId = pendingId ?? crypto.randomUUID();
    setPendingId(requestedId);
    try {
      window.localStorage.setItem(pendingKey, requestedId);
    } catch {
      // The current tab retains the pending draft ID.
    }
    setCreating(true);
    setError("");
    try {
      const receipt = await createDraft(user, requestedId);
      if (receipt.id !== requestedId) throw new Error("Unexpected draft response");
      setPendingId(undefined);
      if (auth.currentUser?.uid === user.uid) {
        open(requestedId);
        try {
          window.localStorage.removeItem(pendingKey);
        } catch {
          // Replaying the same ID remains safe if the marker could not be removed.
        }
      }
    } catch (failure) {
      setError(isAuthError(failure) ? copy.sessionExpired : copy.createFailed);
    } finally {
      setCreating(false);
    }
  }

  function reopen(event: FormEvent) {
    event.preventDefault();
    let candidate = choice.trim();
    if (candidate.includes("#")) {
      candidate = candidate.slice(candidate.lastIndexOf("#") + 1);
    }
    if (!draftIdPattern.test(candidate)) {
      setError(copy.badLink);
      return;
    }
    setError("");
    open(candidate);
  }

  if (draftIdPattern.test(id)) {
    return <DraftEditor key={id} user={user} id={id}
      retained={retainedById[id] ?? { edits: emptyEdits() }} setRetained={setRetained}
      onUnsavedChange={onUnsavedChange} onLeaveApproved={onLeaveApproved}
      onClose={() => navigate(llpDraftPath)} onSignOut={onSignOut} />;
  }

  return (
    <Stack spacing={2} alignItems="flex-start">
      <Stack direction="row" flexWrap="wrap" gap={1}>
        <MKButton color="info" disabled={creating} onClick={start}>
          {creating ? copy.creating : pendingId ? copy.retryCreate : copy.create}
        </MKButton>
        <MKButton color="info" variant="text" disabled={creating} onClick={onSignOut}>{copy.signOut}</MKButton>
      </Stack>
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
        {summaries !== undefined && !listError && summaries.length === 0 && (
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
                  onClick={() => open(summary.id)}>
                  {copy.resumeDraft}
                </MKButton>
              </Stack>
            ))}
            {nextCursor && (
              <MKButton color="info" variant="text" disabled={creating || loadingMore}
                onClick={loadMoreDrafts}>
                {loadingMore ? copy.loadingDrafts : copy.loadMoreDrafts}
              </MKButton>
            )}
          </Stack>
        )}
      </MKBox>
      <MKBox component="form" onSubmit={reopen} sx={{ width: "100%", maxWidth: 560 }}>
        <MKTypography component="h2" variant="h5" mb={1}>{copy.reopen}</MKTypography>
        <Stack direction={{ xs: "column", sm: "row" }} gap={1}>
          <MKInput fullWidth label={copy.draftLink} value={choice} disabled={creating}
            onChange={(event) => setChoice(event.target.value)} />
          <MKButton color="info" variant="outlined" type="submit" disabled={creating || !choice.trim()}>
            {copy.open}
          </MKButton>
        </Stack>
      </MKBox>
      {(error || id) && <MKTypography color="error" variant="body2" role="alert">{error || copy.badLink}</MKTypography>}
    </Stack>
  );
}

export default function LLPApplication() {
  const [auth, setAuth] = useState<Auth>();
  const [user, setUser] = useState<User | null>();
  const [loading, setLoading] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    try {
      const instance = getStagingAuth();
      if (instance) {
        setAuth(instance);
        let previousUid: string | undefined;
        return onAuthStateChanged(instance, (nextUser) => {
          if (!nextUser && previousUid) clearPendingDraft(previousUid);
          previousUid = nextUser?.uid;
          setUser(nextUser);
          setLoading(false);
        });
      }
    } catch {
      // Initialization details are not needed in the form.
    }
    setError(copy.authConfig);
    setLoading(false);
    return undefined;
  }, []);

  async function login() {
    if (!auth || signingIn) return;
    setError("");
    setSigningIn(true);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      await signInWithPopup(auth, provider);
    } catch {
      setError(copy.authFailed);
    } finally {
      setSigningIn(false);
    }
  }

  function logout() {
    if (!auth) return;
    setError("");
    if (user) clearPendingDraft(user.uid);
    void signOut(auth).catch(() => setError(copy.signOutFailed));
  }

  return (
    <>
      <TopLayout />
      <Container component="main" maxWidth="md" sx={{ pt: { xs: 14, md: 16 }, pb: 8 }}>
        <MKTypography component="h1" variant="h2" mb={2}
          sx={{ fontSize: { xs: "2rem", md: "3.25rem" }, lineHeight: 1.15 }}>
          {copy.title}
        </MKTypography>
        {error && <MKTypography color="error" variant="body2" role="alert" mb={1}>{error}</MKTypography>}
        {loading && <MKTypography role="status">{copy.loading}</MKTypography>}
        {auth && user && (
          <DraftErrorBoundary>
            <Drafts key={user.uid} user={user} auth={auth} onSignOut={logout} />
          </DraftErrorBoundary>
        )}
        {auth && !user && !loading && (
          <Stack spacing={2} alignItems="flex-start">
            <MKTypography variant="body2">{copy.account}</MKTypography>
            <MKButton color="info" disabled={signingIn} onClick={login}>
              {signingIn ? copy.signingIn : copy.signIn}
            </MKButton>
          </Stack>
        )}
      </Container>
      <MKBox pt={2} px={1}><DefaultFooter content={footerRoutes} /></MKBox>
    </>
  );
}
