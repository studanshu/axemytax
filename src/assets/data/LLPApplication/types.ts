import type { SlotType } from "api/llpDraft";

export type LlpField = {
  key: string;
  label: string;
  limit: number;
  kind?: "long" | "date" | "capital";
};

export type LlpSlot = { type: SlotType; label: string };
