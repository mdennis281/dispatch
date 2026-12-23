/**
 * Theme, and only theme.
 *
 * Per browser and applied immediately — deliberately NOT part of the settings
 * draft. Routed through the server-side draft it was shared by every device, so
 * opening Settings on one repainted it with another's choice (see stores/theme).
 */
import { Monitor, Moon, Sun, SunMoon } from "lucide-react";
import { useTheme, type ThemePref } from "../../../stores/theme.js";
import { group, segmented, type SectionSettings } from "../schema/types.js";

export const appearanceSettings = (): SectionSettings => ({
  section: "appearance",
  groups: [
    group(undefined, [
      segmented<ThemePref>({
        id: "appearance.theme",
        label: "Theme",
        description: "Light, dark, dim, or follow the operating system.",
        keywords: "dark mode light mode colour color os system appearance",
        scope: "browser",
        useControl: () => {
          const value = useTheme((s) => s.pref);
          const set = useTheme((s) => s.setTheme);
          return {
            value,
            set,
            segments: [
              { value: "dark", label: "Dark", icon: <Moon /> },
              { value: "dim", label: "Dim", icon: <SunMoon /> },
              { value: "light", label: "Light", icon: <Sun /> },
              { value: "system", label: "System", icon: <Monitor /> },
            ],
          };
        },
      }),
    ]),
  ],
});
