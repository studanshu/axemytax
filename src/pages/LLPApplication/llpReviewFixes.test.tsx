/**
 * Component-interaction regression tests for the PR #14 review findings:
 * P2a auto-save/upload concurrency (preparing registration + shared
 * save/upload coordination) and P2b empty-page pagination.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ThemeProvider } from "@mui/material/styles";
import theme from "assets/theme";
import SavedDraftsList from "pages/LLPApplication/SavedDraftsList";

// jsdom in this CRA setup lacks a few platform APIs the app code uses.
const abortSignal = AbortSignal as unknown as Record<string, unknown>;
if (!abortSignal.timeout) {
  abortSignal.timeout = () => new AbortController().signal;
}
if (!abortSignal.any) {
  abortSignal.any = (signals: AbortSignal[]) => signals[0];
}
if (!globalThis.crypto?.randomUUID) {
  let counter = 0;
  Object.defineProperty(globalThis, "crypto", {
    value: {
      randomUUID: () =>
        `123e4567-e89b-42d3-a456-${String(426614174000 + (counter += 1))}`,
    },
  });
}

const user = { uid: "user-1", getIdToken: async () => "token" } as never;
const uuid = (n: number) => `123e4567-e89b-42d3-a456-42661417400${n}`;

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  };
}

function renderWithTheme(node: React.ReactNode) {
  return render(<ThemeProvider theme={theme}>{node}</ThemeProvider>);
}

afterEach(() => {
  jest.restoreAllMocks();
});

// P2b: the backend may return an empty page with a non-null nextCursor
// (revoked memberships filtered server-side). The drafts behind that
// cursor must stay reachable and "No saved drafts" must not show.
test("empty first page with a cursor still offers Load more and reaches drafts", async () => {
  const fetchMock = jest.fn(async (path: string) =>
    path.includes("cursor=")
      ? jsonResponse({
          applications: [{
            id: uuid(7), type: "llp-incorporation", status: "draft",
            revision: 3, createdAt: "2026-12-28T10:00:00.000Z",
            updatedAt: "2026-12-29T10:00:00.000Z",
          }],
          nextCursor: null,
        })
      : jsonResponse({ applications: [], nextCursor: "cursor-after-revoked" }));
  global.fetch = fetchMock as never;
  const onOpen = jest.fn();
  renderWithTheme(<SavedDraftsList user={user} creating={false} onOpen={onOpen} />);

  const loadMore = await screen.findByRole("button", { name: "Load more drafts" });
  expect(screen.queryByText(/No saved drafts yet/)).toBeNull();

  fireEvent.click(loadMore);
  const resume = await screen.findByRole("button", { name: "Resume" });
  expect(screen.getByText(new RegExp(uuid(7)))).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load more drafts" })).toBeNull();
  fireEvent.click(resume);
  expect(onOpen).toHaveBeenCalledWith(uuid(7));
  expect(fetchMock.mock.calls[1][0]).toContain("cursor=cursor-after-revoked");
});

test("empty page with no cursor is the only no-drafts state", async () => {
  global.fetch = jest.fn(async () =>
    jsonResponse({ applications: [], nextCursor: null })) as never;
  renderWithTheme(<SavedDraftsList user={user} creating={false} onOpen={jest.fn()} />);
  expect(await screen.findByText(/No saved drafts yet/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load more drafts" })).toBeNull();
});

test("short page with a cursor keeps Load more (revoked entries filtered)", async () => {
  global.fetch = jest.fn(async () => jsonResponse({
    applications: [{ id: uuid(1), status: "draft", revision: 1 }],
    nextCursor: "more",
  })) as never;
  renderWithTheme(<SavedDraftsList user={user} creating={false} onOpen={jest.fn()} />);
  expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Load more drafts" })).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(/No saved drafts yet/)).toBeNull());
});

// --- P2a: auto-save / upload concurrency ---------------------------------

import { useCallback, useState } from "react";
import { act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import IdentityUpload from "pages/LLPApplication/IdentityUpload";
import DraftEditor from "pages/LLPApplication/DraftEditor";
import { createSaveUploadCoordinator } from "api/llpDraftEdits";
import type { RetainedEdits } from "api/llpDraftEdits";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}
const tick = () => act(async () => { await new Promise((r) => { setTimeout(r, 0); }); });

function chooseFile(container: HTMLElement, index: number, name: string) {
  const input = container.querySelectorAll('input[type="file"]')[index];
  const file = new File(["%PDF-1.4"], name, { type: "application/pdf" });
  fireEvent.change(input, { target: { files: [file] } });
}

// An existing partner's upload clicked during another partner's
// auto-save registers as preparing immediately and its PUT queues
// behind the save instead of racing it.
test("saved-partner upload during a save registers preparing and queues its PUT", async () => {
  const coordinator = createSaveUploadCoordinator();
  const saveGate = deferred<boolean>();
  const save = coordinator.runSave(() => saveGate.promise);
  const putGate = deferred<ReturnType<typeof jsonResponse>>();
  const calls: string[] = [];
  global.fetch = jest.fn(async (path: string, options?: { method?: string }) => {
    calls.push(`${options?.method ?? "GET"} ${path}`);
    if (options?.method === "PUT") return putGate.promise;
    return jsonResponse({ sequence: 0, status: "empty" });
  }) as never;
  const activity: [string, string | undefined][] = [];
  const { container } = renderWithTheme(
    <QueryClientProvider client={new QueryClient()}>
      <IdentityUpload user={user} draftId={uuid(9)} partnerId="partner-a"
        document={{ type: "pan", label: "PAN or e-PAN" }} readOnly={false}
        savedPartner onBeforeUpload={async () => true}
        coordinateUpload={(task) => coordinator.runUpload(task)}
        onActivityChange={(key, value) => activity.push([key, value])} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("No file uploaded")).toBeTruthy();
  chooseFile(container, 0, "pan.pdf");
  fireEvent.click(screen.getByRole("button", { name: "Upload" }));
  await tick();
  // Preparing is registered from the click, before the save settles,
  // and no PUT has started while the save is in flight.
  expect(activity).toContainEqual(["partner-a:pan", "preparing"]);
  expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);

  await act(async () => { saveGate.resolve(true); });
  await save;
  await waitFor(() => expect(calls.some((call) => call.startsWith("PUT"))).toBe(true));
  expect(activity).toContainEqual(["partner-a:pan", "uploading"]);
  const jobId = calls.find((call) => call.startsWith("PUT"))!.split("/").pop();
  await act(async () => {
    putGate.resolve(jsonResponse({ sequence: 1, status: "queued", jobId }));
  });
  await waitFor(() =>
    expect(activity[activity.length - 1]).toEqual(["partner-a:pan", undefined]));
});

// Full editor interleaving: partner B is just added (unsaved), partner A
// already saved. B's first upload silently saves; A's upload clicked
// during that save must not PUT until the save lands; after the save
// clears the pending edits, B's still-preparing upload keeps the
// navigation guard up and B's removal blocked until its PUT finishes.
test("editor: auto-save, existing-partner upload and guards interleave safely", async () => {
  const draftId = uuid(9);
  const record = (value: string) => ({ value, source: "manual", revision: 1 });
  const partnerA = {
    id: "partner-a", generation: 0,
    // Real backend shape (axemytax-api PR #10 identityProcessing).
    identityProcessing: {
      status: "conflicts-pending",
      counts: { uploaded: 2, pending: 0, terminal: 2, review: 2, failed: 0, superseded: 0 },
      documents: {
        pan: { status: "review", sequence: 1, jobId: uuid(2), terminal: true },
        epic: { status: "review", sequence: 1, jobId: uuid(3), terminal: true },
        "masked-aadhaar": { status: "empty", sequence: 0, terminal: false },
        passport: { status: "empty", sequence: 0, terminal: false },
      },
      reconciliation: {
        status: "conflicts-pending",
        conflicts: ["name"],
        fields: {
          name: {
            status: "conflict",
            candidates: [
              { type: "pan", jobId: uuid(2), value: "Asha", decision: "tentative" },
              { type: "epic", jobId: uuid(3), value: "Asha R", decision: null },
            ],
            current: { value: "Asha", source: "manual" },
          },
        },
      },
    },
    fields: { name: record("Asha"), role: record("designatedPartner") },
  };
  const partnerB = {
    id: "partner-b", generation: 0,
    fields: { name: record("Bee"), role: record("designatedPartner") },
  };
  let saved = false;
  const patchGate = deferred<ReturnType<typeof jsonResponse>>();
  const slotGateB = deferred<ReturnType<typeof jsonResponse>>();
  const putGates = new Map<string, ReturnType<typeof deferred<ReturnType<typeof jsonResponse>>>>();
  const calls: string[] = [];
  global.fetch = jest.fn(async (path: string, options?: { method?: string }) => {
    const method = options?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (method === "PATCH") return patchGate.promise;
    if (method === "PUT") {
      const gate = deferred<ReturnType<typeof jsonResponse>>();
      putGates.set(path, gate);
      return gate.promise;
    }
    if (path === `/api/applications/${draftId}`) {
      return jsonResponse({
        id: draftId, status: "draft", revision: saved ? 2 : 1, fields: {},
        partners: saved ? [partnerA, partnerB] : [partnerA],
      });
    }
    if (path.includes("/partners/partner-b/documents/pan")) return slotGateB.promise;
    return jsonResponse({ sequence: 0, status: "empty" });
  }) as never;
  const unsavedChanges: boolean[] = [];

  function Harness() {
    const [retained, setRetained] = useState<RetainedEdits>({
      edits: {
        fields: {},
        partners: [{
          id: "partner-b", op: "add",
          fields: { role: "designatedPartner", name: "Bee" },
        }],
      },
    });
    // Stable identity, as in index.tsx: the editor's unsaved effect
    // cleans up (reporting false) whenever this callback changes.
    const onUnsavedChange = useCallback(
      (value: boolean) => { unsavedChanges.push(value); }, []);
    return (
      <DraftEditor user={user} id={draftId} retained={retained}
        setRetained={setRetained} onClose={jest.fn()} onSignOut={jest.fn()}
        onUnsavedChange={onUnsavedChange}
        onLeaveApproved={jest.fn()} />
    );
  }
  const { container } = renderWithTheme(
    <QueryClientProvider client={new QueryClient()}>
      <Harness />
    </QueryClientProvider>,
  );

  // Partner-level identityProcessing renders from the draft: status,
  // counts, and the conflicted field label.
  expect(await screen.findByText(/Documents disagree/)).toBeTruthy();
  expect(screen.getByText(/2 of 2 uploaded documents processed/)).toBeTruthy();
  expect(screen.getByText(/Documents disagree on: Full name/)).toBeTruthy();
  expect(await screen.findByText("Partner 2")).toBeTruthy();
  await waitFor(() =>
    expect(container.querySelectorAll('input[type="file"]').length).toBe(8));
  chooseFile(container, 0, "a-pan.pdf"); // partner A, PAN slot
  chooseFile(container, 4, "b-pan.pdf"); // partner B, PAN slot
  const uploadButtons = () => screen.getAllByRole("button", { name: "Upload" });
  const removeButtons = () =>
    screen.getAllByRole("button", { name: "Remove partner" }) as HTMLButtonElement[];

  // B's first upload silently saves (PATCH held open).
  fireEvent.click(uploadButtons()[4]);
  await waitFor(() => expect(calls.some((c) => c.startsWith("PATCH"))).toBe(true));
  // A's upload clicked during B's auto-save: preparing, but no PUT yet.
  fireEvent.click(uploadButtons()[0]);
  await tick();
  expect(calls.some((c) => c.startsWith("PUT"))).toBe(false);
  expect(unsavedChanges[unsavedChanges.length - 1]).toBe(true);

  // Save lands and clears the pending edits; A's queued PUT now runs,
  // B is still preparing (its slot-sequence read is held open).
  await act(async () => {
    saved = true;
    patchGate.resolve(jsonResponse({ revision: 2 }));
  });
  await waitFor(() =>
    expect(calls.some((c) => c.startsWith("PUT") && c.includes("partner-a"))).toBe(true));
  expect(calls.some((c) => c.startsWith("PUT") && c.includes("partner-b"))).toBe(false);
  const putA = [...putGates.entries()].find(([path]) => path.includes("partner-a"))!;
  await act(async () => {
    putA[1].resolve(jsonResponse(
      { sequence: 1, status: "queued", jobId: putA[0].split("/").pop() }));
  });
  await tick();
  // Edits are saved (Save disabled: nothing dirty) and A's upload is
  // done, yet B's preparing upload alone keeps the guard up and B's
  // removal blocked.
  expect((screen.getByRole("button", { name: "Save draft" }) as HTMLButtonElement)
    .disabled).toBe(true);
  expect(unsavedChanges[unsavedChanges.length - 1]).toBe(true);
  expect(removeButtons()[1].disabled).toBe(true);

  // B's sequence read returns, its PUT runs and finishes; only then do
  // the guards drop.
  await act(async () => {
    slotGateB.resolve(jsonResponse({ sequence: 0, status: "empty" }));
  });
  await waitFor(() =>
    expect(calls.some((c) => c.startsWith("PUT") && c.includes("partner-b"))).toBe(true));
  const putB = [...putGates.entries()].find(([path]) => path.includes("partner-b"))!;
  await act(async () => {
    putB[1].resolve(jsonResponse(
      { sequence: 1, status: "queued", jobId: putB[0].split("/").pop() }));
  });
  await waitFor(() =>
    expect(unsavedChanges[unsavedChanges.length - 1]).toBe(false));
  expect(removeButtons()[1].disabled).toBe(false);
}, 20_000);
