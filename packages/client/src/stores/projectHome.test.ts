import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.js";
import { activityKey, useProjectHome } from "./projectHome.js";

const PULSE = { projectId: "p", ref: "main", commits: [], prs: [], areas: { "24h": [], "7d": [], "30d": [] }, computedAt: 1 };
const ACTIVITY = { from: 1, to: 2, series: { buckets: [1], bucket: "hour" as const, series: [], total: 0, truncated: 0 } };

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
    vi.spyOn(api.projects, "activity").mockResolvedValueOnce(ACTIVITY).mockResolvedValueOnce({} as never);
    await useProjectHome.getState().loadActivity("p", "7d");
    await useProjectHome.getState().loadActivity("p", "7d");
    expect(useProjectHome.getState().activity[activityKey("p", "7d")]).toEqual(ACTIVITY);
  });
});

it("says that the activity could not be read, and no longer once it can", async () => {
  const key = activityKey("p", "7d");
  vi.spyOn(api.projects, "activity").mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(ACTIVITY);
  await useProjectHome.getState().loadActivity("p", "7d");
  expect(useProjectHome.getState()).toMatchObject({ activity: {}, errors: { [key]: "offline" }, loading: { [key]: false } });
  await useProjectHome.getState().loadActivity("p", "7d");
  expect(useProjectHome.getState().errors[key]).toBeUndefined();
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
