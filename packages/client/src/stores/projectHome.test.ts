import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.js";
import { activityKey, useProjectHome } from "./projectHome.js";

const PULSE = { projectId: "p", ref: "main", commits: [], prs: [], areas: { "24h": [], "7d": [], "30d": [] }, computedAt: 1 };
const SERIES = { buckets: [1], bucket: "hour" as const, series: [], total: 0, truncated: 0 };

beforeEach(() => useProjectHome.setState({ pulses: {}, activity: {}, loading: {}, errors: {} }));
afterEach(() => vi.restoreAllMocks());

// `{}` from the metrics route once took the whole page down, on the way into a project.
describe("an answer of the wrong shape", () => {
  it("leaves the pulse that was there, and says so", async () => {
    vi.spyOn(api.projects, "pulse").mockResolvedValueOnce(PULSE).mockResolvedValueOnce({} as never);
    await useProjectHome.getState().loadPulse("p");
    await useProjectHome.getState().loadPulse("p");
    const { pulses, errors, loading } = useProjectHome.getState();
    expect(pulses.p).toEqual(PULSE);
    expect(errors.p).toMatch(/could not be read/);
    expect(loading.p).toBe(false);
  });

  it("leaves the activity that was there", async () => {
    vi.spyOn(api.metrics, "series").mockResolvedValueOnce(SERIES).mockResolvedValueOnce({} as never);
    await useProjectHome.getState().loadActivity("p", "7d");
    await useProjectHome.getState().loadActivity("p", "7d");
    expect(useProjectHome.getState().activity[activityKey("p", "7d")]?.series).toEqual(SERIES);
  });
});

it("keeps the newer answer when an older one arrives after it", async () => {
  let late!: (pulse: typeof PULSE) => void;
  vi.spyOn(api.projects, "pulse")
    .mockReturnValueOnce(new Promise((done) => (late = done)))
    .mockResolvedValueOnce({ ...PULSE, computedAt: 2 });
  const first = useProjectHome.getState().loadPulse("p");
  await useProjectHome.getState().loadPulse("p");
  late(PULSE);
  await first;
  expect(useProjectHome.getState().pulses.p?.computedAt).toBe(2);
});
