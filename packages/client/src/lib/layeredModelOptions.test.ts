/**
 * A layered model picker offers "Provider default" only when picking it gets
 * you the provider's default.
 *
 * Picking it sends no model, which in a layered picker means "inherit". Under
 * a model pinned by a lower layer (the app's Sonnet beneath a project pinned to
 * Opus) it cleared the pin and silently landed on Sonnet. Project Settings →
 * Chat defaults did exactly that; the Reviewer pane had its own copy of the
 * guard. Both use this now.
 */
import { describe, expect, it } from "vitest";
import type { ModelOption } from "@dispatch/shared";
import { layeredModelOptionsFor } from "./useProviderCatalogs.js";

const catalog = [
  { value: "opus", label: "Opus" },
  { value: "sonnet", label: "Sonnet" },
] as ModelOption[];
const values = (rows: { value: string }[]) => rows.map((r) => r.value);

describe("layeredModelOptionsFor", () => {
  it("drops 'Provider default' when a lower layer pins a model", () => {
    const rows = layeredModelOptionsFor(catalog, "opus", "sonnet");
    expect(values(rows)).toEqual(["opus", "sonnet"]);
  });

  it("keeps it when nothing beneath pins one, because then inheriting IS the provider's default", () => {
    const rows = layeredModelOptionsFor(catalog, "opus", undefined);
    expect(rows[0]).toMatchObject({ value: "", label: "Provider default" });
  });

  it("still flags a pin the catalogue no longer lists", () => {
    const rows = layeredModelOptionsFor(catalog, "retired-model", "sonnet");
    expect(rows.at(-1)).toMatchObject({ value: "retired-model", hint: "not in catalog" });
  });
});
