/** Private GitHub plugin repositories: when the gh login is used, and when it must not be. */
import { describe, expect, it, vi } from "vitest";
import { RepoNotVisible, withGhFallback } from "./fetch.js";
import { PluginInspectError } from "./url.js";

const hidden = () => new RepoNotVisible("repository not found, or it is private", 502);

describe("withGhFallback", () => {
  it("never reads the login when the anonymous request works", async () => {
    const getToken = vi.fn(async () => "tok");
    expect(await withGhFallback("o/r", async (t) => t ?? "anonymous", getToken)).toBe("anonymous");
    expect(getToken).not.toHaveBeenCalled();
  });

  it("retries once with the token when the repository is not visible", async () => {
    const seen: Array<string | undefined> = [];
    const attempt = async (t?: string) => {
      seen.push(t);
      if (!t) throw hidden();
      return "ok";
    };
    expect(await withGhFallback("o/r", attempt, async () => "tok")).toBe("ok");
    expect(seen).toEqual([undefined, "tok"]);
  });

  it("does not send the token after an unrelated failure", async () => {
    const getToken = vi.fn(async () => "tok");
    const attempt = async () => {
      throw new PluginInspectError("timed out talking to the git remote", 504);
    };
    await expect(withGhFallback("o/r", attempt, getToken)).rejects.toMatchObject({ status: 504 });
    expect(getToken).not.toHaveBeenCalled();
  });

  it("says to log in when gh has no token, and that the account cannot see it when it has", async () => {
    const attempt = async () => {
      throw hidden();
    };
    await expect(withGhFallback("o/r", attempt, async () => undefined)).rejects.toThrow(/gh auth login/);
    await expect(withGhFallback("o/r", attempt, async () => "tok")).rejects.toThrow(/cannot see o\/r either/);
  });
});
