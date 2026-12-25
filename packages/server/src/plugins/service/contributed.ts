/**
 * What the installed plugins add to Dispatch right now: guidance, modes, MCP
 * servers and the client folders served to the browser. Read from a plugin's
 * directory once, by `../contributions.ts`; here it is only chosen from.
 */
import { resolve, sep } from "node:path";
import { manifestPathDir, type ModeConfig, type SkillConfig } from "@dispatch/shared";
import type { InstructionFile } from "../../services/authored-config.js";
import type { PluginMcpDeclaration } from "../contributions.js";
import type { PluginRecord } from "./record.js";

export class PluginsContributed {
  constructor(private readonly records: ReadonlyMap<string, PluginRecord>) {}

  /**
   * Plugins whose contributions are IN EFFECT: valid, compatible and enabled.
   * Activation phase is deliberately not consulted — a plugin whose server
   * module threw still has valid skills, and a contributions-only plugin has
   * no module to activate. Id order, which is also activation order, so a
   * name two plugins both claim is resolved the same way everywhere.
   */
  private contributing(): PluginRecord[] {
    return [...this.records.values()]
      // A blocked plugin is not running, and what it contributes may lean on
      // the dependency that is missing (a skill telling the agent to use a
      // backend that is not there) — so it contributes nothing, like one off.
      .filter((r) => r.manifest && !r.incompatible && r.enabled && r.phase !== "blocked")
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Contributed skills, each with the plugin it came from. */
  skills(): Array<{ pluginId: string; skill: SkillConfig }> {
    return this.contributing().flatMap((r) => r.contributions.skills.map((skill) => ({ pluginId: r.id, skill })));
  }

  /** Contributed instructions — injected between shipped and global. */
  instructions(): Array<{ pluginId: string; file: InstructionFile }> {
    return this.contributing().flatMap((r) => r.contributions.instructions.map((file) => ({ pluginId: r.id, file })));
  }

  /** Contributed personas. */
  personas(): Array<{ pluginId: string; file: InstructionFile }> {
    return this.contributing().flatMap((r) => r.contributions.personas.map((file) => ({ pluginId: r.id, file })));
  }

  /** Contributed modes, scope `plugin`, each stamped with its `pluginId`. */
  modes(): ModeConfig[] {
    const seen = new Set<string>();
    const out: ModeConfig[] = [];
    for (const r of this.contributing()) {
      for (const m of r.contributions.modes) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
    }
    return out;
  }

  /**
   * Every declared MCP server from every VALID plugin — disabled ones too,
   * with `byDefault: false` — so the catalog can list what a toggle could turn
   * on. Selection for a session happens in `selectPluginMcpServers`.
   */
  mcpServers(): PluginMcpDeclaration[] {
    const out: PluginMcpDeclaration[] = [];
    for (const r of [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!r.manifest || r.incompatible) continue;
      for (const decl of r.contributions.mcpServers) {
        const on = r.enabled && r.phase !== "blocked";
        out.push({
          ...decl,
          byDefault: on,
          defaultReason: on
            ? `declared by plugin "${r.id}"`
            : r.enabled
              ? `off — plugin "${r.id}" is blocked: ${r.blockedReason ?? "a dependency is missing"}`
              : `off — plugin "${r.id}" is switched off in Settings → Plugins`,
        });
      }
    }
    return out;
  }

  /**
   * The absolute directory served publicly at `/plugins/<id>/`, or undefined
   * when nothing should be: no such plugin, no `client` entry, invalid or
   * incompatible manifest, or the toggle is off. Deactivation (`setEnabled`
   * false) therefore also pulls the client bundle, which is the only "undo"
   * the browser half has — there is no deactivate hook on that side.
   *
   * Belt and braces over the schema: `PluginManifestSchema` already refuses a
   * `client` at the plugin root or beside the server module, but this is the
   * one place a path becomes a public directory, so it re-checks that the
   * resolved directory is strictly INSIDE the plugin dir and not the dir
   * itself. A manifest that somehow got past validation (hand-edited after
   * `load()`, a future schema relaxation) still cannot publish `plugin.yaml`.
   */
  clientRoot(id: string): string | undefined {
    const rec = this.records.get(id);
    const client = rec?.manifest?.client;
    if (!rec || !client || !rec.enabled || rec.incompatible) return undefined;
    // Installed (or toggled on) since boot and never activated: its server
    // half is not running, so its client half has nothing to talk to.
    if (rec.needsRestart && rec.phase !== "active") return undefined;
    if (rec.phase === "blocked") return undefined;
    if (rec.filesReplaced) return undefined;
    const base = resolve(rec.dir);
    const dir = resolve(base, manifestPathDir(client));
    if (dir === base || !dir.startsWith(base + sep)) return undefined;
    return dir;
  }
}
