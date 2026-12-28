// Sample application fixture — synthetic, provisional LLP partner model.
// Demonstrates every reconciliation branch in one partner:
//   panNumber   empty      -> populated by extraction
//   name        manual     -> preserved, conflict flagged (differs)
//   fatherName  confirmed  -> preserved, conflict flagged (differs)
//   dateOfBirth cleared    -> explicitly cleared, NOT restored
// Duplicate delivery of the same runId must then be a no-op.
const field = (value, source, revision, extra = {}) => ({ value, source, revision, provenance: null, tombstone: false, ...extra });

export function sampleApplication(seed, generation) {
  // No absence defaults (round 4): seed/generation are logical identity.
  if (typeof seed !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(seed) || seed.includes("..")) {
    throw new TypeError("sampleApplication: seed must be a path-safe non-empty seed");
  }
  if (!Number.isInteger(generation) || generation < 1) throw new TypeError("sampleApplication: generation must be a positive integer");
  return {
    applicationId: `axemytax-phase0-app-${seed}`,
    status: "draft",
    appliedRuns: [],
    conflicts: [],
    partners: [{
      partnerId: `axemytax-phase0-partner-${seed}`,
      generation,
      removed: false,
      slotState: {},
      fields: {
        panNumber: field(null, "empty", 0),
        name: field("Synthetic Partner (typed by hand)", "manual", 3),
        fatherName: field("Synthetic Father Confirmed", "confirmed", 5),
        dateOfBirth: field(null, "cleared", 2, { tombstone: true }),
      },
    }],
  };
}
export const SLOT = "partner-pan";
