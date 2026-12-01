/**
 * The provider list and each provider's model catalog, fetched when a pane
 * mounts — the same two reads the app-wide Chat defaults make, and for the same
 * reason: a provider installed since the last visit should show up without a
 * reload, and "not installed" is worth saying before someone points a chat at
 * it and waits for a turn that fails on its first message.
 *
 * Shared by the Reviewer pane and the project Chat-defaults pane; a second copy
 * is where one of them stops refreshing.
 */
import { useEffect, useState } from "react";
import type { HarnessKind, ModelOption } from "@dispatch/shared";
import { api, type HarnessInfo } from "./api.js";

export function useProviderCatalogs() {
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);
  const [catalogs, setCatalogs] = useState<Partial<Record<HarnessKind, ModelOption[]>>>({});
  useEffect(() => {
    let live = true;
    // Catalogues only for providers the server actually has — a static id
    // list would miss every provider registered at runtime.
    void api.harnesses
      .list()
      .then((h) => {
        if (!live) return;
        setHarnesses(h);
        for (const { kind } of h) {
          void api.models
            .list(kind)
            .then((models) => live && setCatalogs((current) => ({ ...current, [kind]: models })))
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return { harnesses, catalogs };
}

/**
 * The hint a provider row wears in a picker: its version (or where it was
 * found), "not installed", or nothing until the list has loaded — "not
 * installed" flashing on every provider for the length of a fetch reads as a
 * broken install. Five panes spelled this out, and one had lost the guard.
 */
export function providerRuntimeHint(harnesses: HarnessInfo[], kind: HarnessKind): string | undefined {
  if (!harnesses.length) return undefined;
  const runtime = harnesses.find((h) => h.kind === kind)?.runtime;
  return runtime?.available ? (runtime.version ?? runtime.source) : "not installed";
}

/**
 * One provider's model picker rows: the unpinned default, its catalog, and a
 * pin the catalog no longer lists (a retired model, a hand-edited id). That pin
 * is still what the config says, so it is shown flagged rather than as a blank
 * chip implying nothing is pinned.
 */
export function modelOptionsFor(
  catalog: readonly ModelOption[],
  pinned?: string,
): { value: string; label: string; hint?: string }[] {
  return [
    { value: "", label: "Provider default", hint: "unpinned" },
    ...catalog.map((m) => ({ value: m.value, label: m.label, hint: m.hint })),
    ...(pinned && !catalog.some((m) => m.value === pinned)
      ? [{ value: pinned, label: pinned, hint: "not in catalog" }]
      : []),
  ];
}
