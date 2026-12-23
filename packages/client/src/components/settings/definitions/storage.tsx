/**
 * Browser storage: the survey of what THIS browser keeps (a device-local
 * block), then the artifact cache budgets — which are server settings, one
 * value for every device, saved with the bar like Retention. They live here
 * rather than in Retention because the question they answer is "how much of
 * this device may the cache take", and the only sensible place to answer it is
 * beside the meter showing how much it takes now.
 */
import {
  ARTIFACT_CACHE_MB_CEILING,
  ARTIFACT_PRELOAD_MB_CEILING,
  DEFAULT_ARTIFACT_CACHE_MB,
  DEFAULT_ARTIFACT_PRELOAD_MB,
} from "@dispatch/shared";
import { BrowserStorageSurvey } from "../sections/BrowserStorageSection.js";
import { custom, group, type SectionSettings } from "../schema/types.js";
import { retentionNumber } from "./retention.js";

export function storageSettings(): SectionSettings {
  return {
    section: "storage",
    groups: [
      group(undefined, [
        custom({
          id: "storage.survey",
          label: "Storage in this browser",
          description: "What this browser keeps for Dispatch, and clearing it.",
          keywords: "indexeddb localstorage sessionstorage quota persist cache clear origin usage",
          scope: "browser",
          layout: "bare",
          Component: BrowserStorageSurvey,
        }),
      ]),
      // Validated here as well as by the server's schema so an out-of-range
      // number is explained beside the field it came from, not as a zod message
      // in the save bar. Preloading fetches a newly published artifact in the
      // open project before you open it, skipped under Data Saver. A project can
      // narrow both under its Retention.
      group(
        "Artifact cache limits",
        [
          retentionNumber(
            "artifactCacheMb",
            {
              label: "Cache up to",
              description: "Lowering it evicts the least recently opened artifacts on save.",
              keywords: "artifact cache size limit budget megabytes",
            },
            {
              hint: "MB; 0 = off",
              placeholder: `${DEFAULT_ARTIFACT_CACHE_MB} (default)`,
              ceiling: ARTIFACT_CACHE_MB_CEILING,
              ceilingError: `At most ${ARTIFACT_CACHE_MB_CEILING.toLocaleString()} MB.`,
            },
          ),
          retentionNumber(
            "artifactPreloadMb",
            {
              label: "Preload files up to",
              description: "Fetch a newly published artifact's files ahead of opening it, up to this size.",
              keywords: "artifact preload prefetch size limit megabytes",
            },
            {
              hint: "MB; 0 = page only",
              placeholder: `${DEFAULT_ARTIFACT_PRELOAD_MB} (default)`,
              ceiling: ARTIFACT_PRELOAD_MB_CEILING,
              ceilingError: `At most ${ARTIFACT_PRELOAD_MB_CEILING} MB — no asset bundle is larger.`,
            },
          ),
        ],
        "Applies to every browser.",
      ),
    ],
  };
}
