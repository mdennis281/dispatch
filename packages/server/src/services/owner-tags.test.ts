import { describe, expect, it } from "vitest";
import { dropInheritedTags, ownerEnvFor, parseEnviron, withLinuxTags } from "./owner-tags.js";

describe("parseEnviron", () => {
  it("finds the tag wherever it sits in the block", () => {
    const tag = { chatId: "c1", instanceId: "i1", origin: "mcp:playwright" };
    const own = "DISPATCH_OWNER_CHAT=c1\0DISPATCH_OWNER_INSTANCE=i1\0DISPATCH_OWNER_ORIGIN=mcp:playwright";
    expect(parseEnviron(`${own}\0PATH=/bin\0`)).toEqual(tag);
    expect(parseEnviron(`PATH=/bin\0${own}`)).toEqual(tag);
  });

  it("is no tag without a chat, or when the name is only part of another", () => {
    expect(parseEnviron("PATH=/bin\0DISPATCH_OWNER_INSTANCE=i1\0")).toBeUndefined();
    expect(parseEnviron("XDISPATCH_OWNER_CHAT=c1\0NOTE=DISPATCH_OWNER_CHAT=c2\0")).toBeUndefined();
    expect(parseEnviron("DISPATCH_OWNER_CHAT=\0")).toBeUndefined();
  });
});

describe("withLinuxTags", () => {
  it("keeps a row whose environment cannot be read", async () => {
    const rows = await withLinuxTags([{ pid: 1 }, { pid: 2 }], async (pid) => {
      if (pid === 1) throw new Error("EACCES");
      return "DISPATCH_OWNER_CHAT=c1\0";
    });
    expect(rows).toEqual([{ pid: 1 }, { pid: 2, owner: { chatId: "c1" } }]);
  });
});

describe("ownerEnvFor", () => {
  it("is empty without a chat, or without an instance to qualify it", () => {
    expect(ownerEnvFor(() => "i1")(undefined, "subapp:web")).toEqual({});
    expect(ownerEnvFor(() => undefined)("c1")).toEqual({});
    expect(ownerEnvFor(() => "i1")("c1")).toEqual({ DISPATCH_OWNER_CHAT: "c1", DISPATCH_OWNER_INSTANCE: "i1" });
  });
});

describe("dropInheritedTags", () => {
  it("removes every owner tag and nothing else", () => {
    const env = { DISPATCH_OWNER_CHAT: "c1", dispatch_owner_origin: "x", DISPATCH_PORT: "4318" };
    dropInheritedTags(env);
    expect(env).toEqual({ DISPATCH_PORT: "4318" });
  });
});
