import assert from "node:assert/strict";
import { test } from "node:test";
import { saveDraft, uploadIdentity } from "../src/api/llpDraft.ts";
import { rebaseEdits } from "../src/api/llpDraftEdits.ts";

const record = (value, source = "manual") => ({ value, source, revision: 1 });

test("lost save response reconciles committed adds and clears without repeating them", () => {
  const draft = {
    fields: { proposedName: record("Example LLP") },
    partners: [{
      id: "stable-partner-id",
      fields: { role: record("designatedPartner"), fatherName: record(null, "cleared") },
    }],
  };
  const pending = {
    fields: { proposedName: " Example LLP ", mainObjects: "New draft text" },
    partners: [{ id: "stable-partner-id", op: "add", fields: { role: "designatedPartner", fatherName: "" } }],
  };
  const base = { fields: { proposedName: record("Example LLP") }, partners: [] };
  assert.deepEqual(rebaseEdits(draft, pending, base), {
    edits: { fields: { mainObjects: "New draft text" }, partners: [] },
    unavailable: false,
    reviewAgain: false,
    conflicts: [],
  });
});

test("reload preserves an explicit clear against a new extracted value and never revives a removed partner", () => {
  const draft = {
    fields: {},
    partners: [{ id: "active-partner", fields: { name: record("Extracted", "extraction") } }],
  };
  const pending = {
    fields: {},
    partners: [
      { id: "active-partner", op: "edit", fields: { name: "" } },
      { id: "removed-partner", op: "edit", fields: { name: "Manual value" } },
    ],
  };
  assert.deepEqual(rebaseEdits(draft, pending, draft), {
    edits: { fields: {}, partners: [{ id: "active-partner", op: "edit", fields: { name: "" } }] },
    unavailable: true,
    reviewAgain: false,
    conflicts: [],
  });
});

test("upload retry uses the same raw bytes and sequence, and rejects a mismatched receipt", async (t) => {
  const user = { getIdToken: async () => "test-token" };
  const slot = { draftId: "application", partnerId: "partner", type: "masked-aadhaar" };
  const upload = {
    id: "selected-job",
    sequence: 3,
    aadhaarMasked: true,
    mime: "application/pdf",
    file: new File(["example bytes"], "identity.pdf", { type: "application/pdf" }),
  };
  const mocked = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ jobId: "another-job", sequence: 4, status: "queued" }, { status: 202 }));
  await assert.rejects(uploadIdentity(user, slot, { ...upload, aadhaarMasked: false }),
    { code: "masked_aadhaar_required" });
  assert.equal(mocked.mock.callCount(), 0);
  await assert.rejects(uploadIdentity(user, slot, upload), { status: 502 });
  mocked.mock.mockImplementation(async () =>
    Response.json({ jobId: upload.id, sequence: 4, status: "queued", observations: {} }, { status: 202 }));
  const result = await uploadIdentity(user, slot, upload);
  assert.equal(result.jobId, upload.id);
  assert.equal(result.observations, undefined);
  assert.equal(mocked.mock.callCount(), 2);
  for (const call of mocked.mock.calls) {
    const [path, options] = call.arguments;
    assert.equal(path, "/api/applications/application/partners/partner/documents/masked-aadhaar/selected-job");
    assert.equal(options.body, upload.file);
    assert.equal(options.headers.get("If-Match"), '"3"');
    assert.equal(options.headers.get("X-Aadhaar-Masked"), "true");
  }
});

test("reload keeps manual edits and asks for fresh review of an unsaved acceptance", () => {
  const pending = {
    fields: {},
    partners: [{
      id: "partner", op: "edit", fields: { fatherName: "", name: "Manual alternative" },
      identityAcceptances: {
        name: { type: "pan", jobId: "previous-job", sequence: 1, value: "Candidate" },
      },
    }],
  };
  const draft = { fields: {}, partners: [{ id: "partner", fields: {} }] };
  const base = structuredClone(draft);
  assert.deepEqual(rebaseEdits(draft, pending, base), {
    edits: { fields: {}, partners: [{ id: "partner", op: "edit", fields: { name: "Manual alternative" } }] },
    unavailable: false, reviewAgain: true, conflicts: [],
  });
  draft.partners[0].fields.name = {
    source: "confirmed", value: "Candidate", provenance: { type: "pan", jobId: "previous-job" },
  };
  assert.deepEqual(rebaseEdits(draft, pending, base), {
    edits: { fields: {}, partners: [] },
    unavailable: false, reviewAgain: false, conflicts: [],
  });
});

test("confirmation sends slot identity without sending candidate display text", async (t) => {
  const user = { getIdToken: async () => "test-token" };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 8 }));
  await saveDraft(user, { id: "application", revision: 7 }, {
    fields: {},
    partners: [{
      id: "partner", op: "edit", fields: { fatherName: "", name: "Manual alternative" },
      identityAcceptances: {
        name: { type: "pan", jobId: "selected-job", sequence: 1, value: "Display text" },
      },
    }],
  });
  const [, options] = fetch.mock.calls[0].arguments;
  assert.deepEqual(JSON.parse(options.body), {
    revision: 7,
    fields: {},
    partners: [{
      id: "partner", op: "edit", fields: { fatherName: null },
      identityAcceptances: { name: { type: "pan", jobId: "selected-job", sequence: 1 } },
    }],
  });
});
