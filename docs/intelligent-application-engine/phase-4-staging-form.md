# Phase 4 LLP staging form

The [backend README](https://github.com/studanshu/axemytax-api#minimal-staging-poc--current-implementation-handoff)
defines the minimal staging scope. The form at `/llp-application` uses the
merged Phase 2 draft endpoints and Phase 3 identity slots.

## Owner workflow

1. Sign in with Google and start a draft. Bookmark the page after it opens.
   To reopen it on the same Preview origin, use the saved link or paste its
   draft ID into **Open a saved draft**. Google Sign-In and backend owner
   checks apply on every reopen.
2. Enter LLP details and add partners. Save incomplete drafts as needed.
   The **Save draft** button writes business and partner changes together.
   If a save cannot be confirmed, reload the saved draft, review any
   remaining edits and save again.
3. Save a designated partner, then choose the applicable identity slot
   and upload a real authorized file. Each slot accepts one PDF, JPEG or
   PNG up to 4 MiB. Use a single two-page PDF for two sides. For Aadhaar,
   choose a masked copy and confirm the first eight digits are hidden.
   Use a readable image or PDF if the original PDF is password-protected.
4. Continue editing while a file is queued or processing. If the upload
   response is interrupted, refresh status or retry the same selected
   file. After reopening, the displayed status comes from the backend.
   Once a job is ready for review, **Reload saved draft** displays any
   tentative fields already reconciled by Phase 3. Review decisions are
   Phase 5. Manual field entry and replacement uploads work in Phase 4.

## Staging configuration for Phase 8

- Use the existing `axemytax-staging` Firebase project and register or
  reuse one Firebase Web App. Supply its public Web App API key and app ID
  as `REACT_APP_LLP_FIREBASE_API_KEY` and `REACT_APP_LLP_FIREBASE_APP_ID`
  in the Vercel Preview environment. Authorize the exact Preview hostname
  in Firebase Authentication and use the existing Google provider. Keep
  a stable Preview origin for bookmarked drafts and returning sessions.
- Enable Vercel system environment variables so the staging build can
  verify `VERCEL_ENV=preview`. Deploy manually with
  `vercel deploy --local-config vercel.staging.json`. The staging config
  enables the route, serves its deep link, and forwards `/api/*` to the
  staging Cloud Run backend. The backend deployment and runtime IAM
  requirements are in the backend README.
- Phase 7 supplies automatic processing independent of the browser.
  Phase 8 verifies the deployed flow with authorized real documents and
  includes a deep-link reload, Google sign-in, a two-account owner check,
  edits after upload, a rejected or failed file, retries, and resume
  after browser closure.
