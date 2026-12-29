# Phase 5 LLP identity review

1. **Upload documents** shows the draft fields and every designated
   partner's upload slots. Save newly added partners before uploading.
   Choose **Continue to review** when ready. Upload status continues to
   update while the review screen is open.
2. **Review document values** groups candidates by partner and field.
   Compare the values and their document sources and select one value
   per field, or keep the current draft value. Use **Back to uploads**
   to enter a correction or replace a file. Moving between screens
   preserves pending selections and draft edits.

**Save draft** confirms selected suggestions and saves ordinary edits
together. The server copies the value from the current review job and
retains its source. If a document changed or the save outcome is
uncertain, reload the draft and the slot statuses. Ordinary unsaved edits
remain pending. Pick current suggestions again if they were not already
confirmed by the save.

The frontend depends on the extended existing draft PATCH in
[API PR #5](https://github.com/studanshu/axemytax-api/pull/5).
Phase 6 adds internal submission. Phase 7 wires unattended processing.
Phase 8 verifies the deployed flow with authorized real documents.
