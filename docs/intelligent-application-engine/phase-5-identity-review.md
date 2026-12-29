# Phase 5 LLP identity review

Review identity suggestions in the same LLP draft, under each designated
partner's document slots. Choose **Use suggestion** to fill the matching
partner field for the next save. Check the printed value and any warning
about low confidence, a supplemental page, or conflicting documents.
When two current documents disagree, each slot shows its own candidate.
Use the partner field to enter a correction or to supply missing values.
**Undo selection** restores the saved field until another edit is made.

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
