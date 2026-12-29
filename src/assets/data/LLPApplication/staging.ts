import type { LlpField, LlpSlot } from "assets/data/LLPApplication/types";

export const businessFields: LlpField[] = [
  { key: "proposedName", label: "Proposed LLP name", limit: 200 },
  { key: "mainObjects", label: "Main business activities", limit: 8000, kind: "long" },
  { key: "totalCapitalContribution", label: "Total capital contribution (₹)", limit: 18, kind: "capital" },
  { key: "registeredOfficeAddress", label: "Registered office address", limit: 1000, kind: "long" },
];

// Manual partner inputs. PAN is deliberately absent: it comes from the
// partner's identity documents (review/confirm), never typed upfront, and
// is shown read-only once a document provides it.
export const partnerFields: LlpField[] = [
  { key: "name", label: "Full name", limit: 200 },
  { key: "fatherName", label: "Father’s name", limit: 200 },
  { key: "dateOfBirth", label: "Date of birth", limit: 10, kind: "date" },
  { key: "capitalContribution", label: "Capital contribution (₹)", limit: 18, kind: "capital" },
];

export const panField: LlpField = { key: "panNumber", label: "PAN", limit: 32 };

// Fields identity documents can suggest, in review order. Includes PAN
// (document-derived) and excludes capital contribution (manual only).
export const partnerReviewFields: LlpField[] = [
  partnerFields[0], partnerFields[1], partnerFields[2], panField,
];

export const identitySlots: LlpSlot[] = [
  { type: "pan", label: "PAN or e-PAN" },
  { type: "masked-aadhaar", label: "Masked Aadhaar" },
  { type: "epic", label: "Voter ID or e-EPIC" },
  { type: "passport", label: "Indian passport" },
];

export const copy = {
  routeName: "LLP draft",
  title: "LLP incorporation draft",
  account: "Sign in with Google to create or reopen a draft.",
  signIn: "Sign in with Google",
  signOut: "Sign out",
  signOutFailed: "Sign-out couldn’t finish. Try again.",
  loading: "Loading…",
  signingIn: "Opening Google Sign-In…",
  authFailed: "Google Sign-In couldn’t finish. Try again and allow the sign-in pop-up.",
  authConfig: "Google Sign-In is unavailable on this page.",
  create: "Start a new draft",
  creating: "Creating draft…",
  retryCreate: "Retry creating this draft",
  createFailed: "The draft could not be opened. Retry to use the same draft link.",
  reopen: "Open with a draft link",
  savedDrafts: "Your saved drafts",
  loadingDrafts: "Loading your saved drafts…",
  noDrafts: "No saved drafts yet. Start a new draft above.",
  draftsFailed: "Your saved drafts could not be loaded. Try again, or open a draft with its link below.",
  retryDrafts: "Retry loading drafts",
  resumeDraft: "Resume",
  loadMoreDrafts: "Load more drafts",
  lastUpdated: (date: string) => `Last updated ${date}`,
  draftStatuses: { draft: "Draft", submitted: "Submitted" } as Record<string, string>,
  open: "Open draft",
  draftLink: "Draft link or ID",
  badLink: "Enter an LLP draft link or a valid draft ID.",
  resume: "Bookmark this page to reopen your saved draft and check upload status.",
  instructions: "Add each partner, then upload their identity documents. You can save an incomplete draft at any time; partner details save automatically before their first upload.",
  business: "LLP details",
  partners: "Partners",
  partner: (index: number) => `Partner ${index + 1}`,
  add: "Add partner",
  remove: "Remove partner",
  role: "Role",
  noRole: "Select role",
  roles: { partner: "Partner", designatedPartner: "Designated partner" },
  save: "Save draft",
  saving: "Saving…",
  saved: "Draft saved.",
  unsaved: "Unsaved changes",
  leaveDraft: "Leave with unsaved changes?",
  sessionExpired: "Your sign-in is no longer valid for this account. Sign in again to continue; unsaved changes on this screen will be lost.",
  signInAgain: "Sign in again",
  renderFailed: "This draft screen could not be displayed. Reload the page to try again; saved details are unaffected.",
  reloadPage: "Reload page",
  uploadBlocksSubmit: "Wait for document uploads to finish, or resolve an unconfirmed upload, before submitting.",
  uploadBlocksSave: "Wait for the document upload to finish before saving.",
  uploadBlocksRemove: "Resolve this partner’s document upload before removing them or changing their role.",
  conflictHeading: "These pending changes conflict with newer saved details, so they were not kept for the next save. Re-enter any you still want:",
  conflictField: (label: string, pending: string, saved: string | null) =>
    `${label}: your unsaved “${pending}” vs saved ${saved === null ? "(blank)" : `“${saved}”`}`,
  conflictRemove: (label: string) =>
    `${label}: this partner changed in the saved draft, so the pending removal was not kept.`,
  statusStale: "Showing the last known status; the latest check failed.",
  refresh: "Reload saved draft",
  refreshStatus: "Refresh status",
  retryLoad: "Try loading again",
  close: "Back to drafts",
  closed: "This draft is closed.",
  denied: "This draft isn’t available to this account. Check the link or sign in again.",
  loadFailed: "The saved draft could not be loaded. Try again.",
  saveFailed: "The save could not be confirmed. Reload the saved draft to check, then save any remaining changes.",
  saveConflict: "The saved draft changed. Reload it to review your pending edits before saving again.",
  refreshed: "Latest draft loaded. Review and save any remaining edits.",
  unavailablePartner: "A partner is no longer in the saved draft. Their pending changes could not be restored.",
  invalidPatch: "Check the field values and try saving again.",
  capitalFormat: "Use up to 15 digits and two decimal places.",
  patchTooLarge: "Save fewer changes at a time.",
  tentative: "Filled from a document. Check before saving any correction.",
  documents: "Identity documents",
  documentHelp: "Use PDF, JPEG or PNG up to 4 MiB. For two sides, use a two-page PDF with the identity page first.",
  mask: "I confirm the first eight Aadhaar digits are hidden.",
  choose: "Choose file",
  upload: "Upload",
  uploading: "Uploading…",
  retryUpload: "Retry same file",
  chooseAgain: "Choose another file",
  statusFailed: "Couldn’t check upload status.",
  wrongFile: "Choose a readable PDF, JPEG or PNG up to 4 MiB.",
  uploadFailed: "The upload could not be confirmed. Check status or retry the same file.",
  slots: {
    empty: "No file uploaded",
    queued: "Queued",
    uploaded: "Uploaded",
    processing: "Processing",
    "awaiting-agent": "Processing",
    review: "Ready for review",
    failed: "Processing failed",
    superseded: "Replaced",
  } as Record<string, string>,
  unknownStatus: "Check upload status",
  uploadErrors: {
    identity_file_type: "Choose a PDF, JPEG or PNG file.",
    identity_file_too_large: "Choose a file up to 4 MiB.",
    identity_file_invalid: "Choose a readable PDF, JPEG or PNG file.",
    masked_aadhaar_required: "Use a masked Aadhaar copy with the first eight digits hidden.",
    identity_type_mismatch: "The document type doesn’t match this slot. Use the matching slot or choose another file.",
    identity_slot_conflict: "This slot changed. Check its latest status before uploading again.",
    identity_job_superseded: "Another upload has replaced this one. Check the latest status.",
    designated_partner_required: "Save this partner before uploading.",
    draft_closed: "This draft is closed.",
    not_found: "This upload slot isn’t available. Reload the draft or sign in again.",
  } as Record<string, string>,
  processingFailed: "Try a readable replacement or complete the partner fields manually.",
  reviewReload: "Reload the saved draft before using these suggestions.",
  reviewAgain: "Choose any unsaved document suggestions again. Your other pending edits are still here.",
  uploadStep: "Upload documents",
  reviewStep: "Review document values",
  nextToReview: "Continue to review",
  backToUploads: "Back to uploads",
  reviewInstructions: "Compare the values by field and choose one. Go back to enter a correction or upload a replacement.",
  reviewProcessing: "Some documents are still processing. Their values will appear here when ready.",
  reviewUnavailable: "Go back and add a partner to upload their documents.",
  reviewNoDocuments: "No documents yet for this partner. Go back to uploads to add identity documents.",
  panFromDocument: "PAN will appear here from this partner’s identity documents.",
  // Partner-level document-processing status (backend
  // `identityProcessing` on the draft partner; rendered only when the
  // draft carries a known, non-empty status). "Complete" means every
  // uploaded document finished — including any that failed, which the
  // counts line names.
  partnerProcessing: {
    processing: "Documents processing…",
    partial: "Some documents processed; others still processing.",
    complete: "All uploaded documents finished processing.",
    "conflicts-pending": "Documents disagree — check them in the review step.",
  } as Record<string, string>,
  partnerProcessingCounts: (counts: {
    uploaded: number; pending: number; terminal: number; failed: number;
  }) => {
    const processed = `${counts.terminal} of ${counts.uploaded} uploaded ` +
      `${counts.uploaded === 1 ? "document" : "documents"} processed`;
    const pending = counts.pending
      ? `, ${counts.pending} still processing` : "";
    const failed = counts.failed
      ? `, ${counts.failed} failed — upload a replacement` : "";
    return `${processed}${pending}${failed}.`;
  },
  partnerProcessingConflicts: (labels: string) =>
    `Documents disagree on: ${labels}.`,
  autoSaveFailed: "This partner’s details could not be saved, so the upload did not start. Check the details above and try the upload again.",
  leaveBlank: "Keep blank",
  changedSelection: "Selected document changed. Choose a current value or keep the draft value.",
  reviewOption: (label: string, value: string) => `${label}: ${value}`,
  reviewSavedValue: (value: string) => `Current draft value: ${value}`,
  undoSuggestion: "Undo selection",
  selectedSuggestion: "Selected for the next save.",
  confirmedSuggestion: "Confirmed in the draft.",
  submission: {
    heading: "Submit for internal review",
    savedOnly: "Save your edits and document selections before submitting. Only saved manual entries and confirmed document values are included.",
    caHeading: "Items for your chartered accountant to confirm",
    caItems: [
      "Registered office documents and identity and address evidence for resident and non-resident partners",
      "Any remaining DIN details, fees, taxes, payments and the filing schedule",
    ],
    confirm: "Submitting locks this draft. The saved details will be available for internal review. Statutory filing is a separate step.",
    submit: "Submit application",
    submitting: "Submitting…",
    cancel: "Cancel",
    received: "Application submitted for internal review",
    reference: (id: string) => `Reference ${id}`,
    time: (date: string) => `Submitted on ${date}`,
    incomplete: "Complete and save these details before submitting.",
    designatedPartners: "Add at least two designated partners.",
    failed: "Submission could not be confirmed. Reload the saved draft to check whether it went through.",
    conflict: "The saved draft changed. Reload and review the latest details before you submit.",
    tooLarge: "The saved details exceed the submission limit. Contact AxeMyTax for help.",
    unknownProblems: "Some saved details are incomplete in ways this screen cannot list. Reload the saved draft and check every field.",
  },
  noSuggestions: "No usable values were found in these documents yet. Upload another document or enter the partner details manually.",
  conflictingSuggestion: "Documents disagree on this field. Check both documents before choosing a value.",
  documentPage: (page: number) => `Page ${page}`,
  reviewNotes: {
    review_low_confidence: "Low confidence. Verify against the document.",
    review_supplemental_page: "From a supplemental page. Verify before using.",
  } as Record<string, string>,
};
