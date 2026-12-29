import { useEffect, useState } from "react";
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
import { createDraft, draftIdPattern } from "api/llpDraft";
import { llpDraftPath } from "api/llpStaging";
import DraftEditor from "pages/LLPApplication/DraftEditor";

const { copy } = llpFormData;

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
  const pendingKey = `llp:pending-draft:${user.uid}`;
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
    } catch {
      setError(copy.createFailed);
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
        return onAuthStateChanged(instance, (nextUser) => {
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
        {auth && user && <Drafts key={user.uid} user={user} auth={auth} onSignOut={logout} />}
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
