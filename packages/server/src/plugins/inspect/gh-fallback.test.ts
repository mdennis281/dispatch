/** Private GitHub plugin repositories: when the gh login is used, and when it must not be. */
import { describe, expect, it, vi } from "vitest";
import { RepoNotVisible, githubAuthEnv, withGhFallback } from "./fetch.js";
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

  it("gives no login advice for a missing commit, which a visible repository also answers", async () => {
    const attempt = async () => {
      throw new RepoNotVisible("commit abc was not found in o/r, or the repository is private", 404);
    };
    for (const token of [undefined, "tok"]) {
      await expect(withGhFallback("o/r", attempt, async () => token)).rejects.toThrow(/or the repository is private$/);
    }
  });
});

describe("githubAuthEnv", () => {
  it("adds to git config already in the environment instead of replacing it", () => {
    expect(Object.keys(githubAuthEnv("tok", {})).sort()).toEqual(["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]);
    const env = githubAuthEnv("tok", { GIT_CONFIG_COUNT: "2" });
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_KEY_2).toBe("http.https://github.com/.extraHeader");
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
  });
});
