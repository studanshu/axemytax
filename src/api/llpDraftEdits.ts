import type { Draft, DraftEdits, FieldEdits, FieldRecords, PartnerEdit } from "api/llpDraft";

export const emptyEdits = (): DraftEdits => ({ fields: {}, partners: [] });

export function hasEdits(edits: DraftEdits) {
  return Object.keys(edits.fields).length > 0 || edits.partners.length > 0;
}

function remainingFields(saved: FieldRecords, pending: FieldEdits): FieldEdits {
  return Object.fromEntries(Object.entries(pending).filter(([key, raw]) => {
    const value = (key === "panNumber" ? raw.trim().toUpperCase() : raw.trim()) || null;
    const source = value === null ? "cleared" : "manual";
    return saved[key]?.source !== source || saved[key]?.value !== value;
  }));
}

export function rebaseEdits(draft: Draft, pending: DraftEdits) {
  const byId = new Map(draft.partners.map((partner) => [partner.id, partner]));
  let unavailable = false;
  const partners = pending.partners.flatMap<PartnerEdit>((change) => {
    const saved = byId.get(change.id);
    if (change.op === "remove") return saved ? [change] : [];
    if (!saved) {
      if (change.op === "add") return [change];
      unavailable = true;
      return [];
    }
    const fields = remainingFields(saved.fields, change.fields);
    return Object.keys(fields).length ? [{ id: change.id, op: "edit", fields }] : [];
  });
  return { edits: { fields: remainingFields(draft.fields, pending.fields), partners }, unavailable };
}
