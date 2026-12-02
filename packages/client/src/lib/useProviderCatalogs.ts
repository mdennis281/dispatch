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

/**
 * {@link modelOptionsFor} for a LAYERED model picker, one that also has an
 * "Inherit · …" row.
 *
 * Picking "Provider default" sends no model, and in a layered picker "no
 * model" means "inherit". So with a model pinned BENEATH this layer (the app's
 * Sonnet under a project pinned to Opus), that row didn't give you the
 * provider's default: it cleared the pin and silently landed on Sonnet, while
 * the inherit row right above it said exactly that, honestly. There is no
 * value that pins "the provider's default" over a lower layer's model, so the
 * row is only offered when it means what it says, i.e. nothing beneath pins a
 * model and inheriting IS the provider's default.
 */
export function layeredModelOptionsFor(
  catalog: readonly ModelOption[],
  shown: string | undefined,
  inherited: string | undefined,
): { value: string; label: string; hint?: string }[] {
  const rows = modelOptionsFor(catalog, shown);
  return inherited === undefined ? rows : rows.filter((o) => o.value !== "");
}
