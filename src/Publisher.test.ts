import { describe, it, expect, vi, beforeEach } from "vitest";

const client = vi.hoisted(() => ({
  getUserInfo: vi.fn(),
  getSiteByName: vi.fn(),
  deleteFiles: vi.fn(),
  syncFiles: vi.fn(),
  publishFiles: vi.fn(),
  uploadToR2: vi.fn(),
  getSiteStatus: vi.fn(),
  allowGithubSyncOverwrite: vi.fn(),
}));

vi.mock("./settings", () => ({ API_URL: "https://example.test" }));
vi.mock("./FlowershowClient", async (importActual) => ({
  ...(await importActual<typeof import("./FlowershowClient")>()),
  FlowershowClient: vi.fn(() => client),
}));

import Publisher from "./Publisher";
import { SiteNotFoundError } from "./FlowershowClient";
import { FlowershowError } from "./utils";

const settings = {
  flowershowToken: "t",
  siteName: "my-vault",
  rootDir: "",
  excludePatterns: [],
  lastSeenVersion: "",
};

const site = (id: string) => ({
  site: { id, projectName: "my-vault", url: `https://${id}.example.test` },
});

describe("Publisher after the site is deleted and recreated (#1206)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.getUserInfo.mockResolvedValue({ username: "alice" });
    client.syncFiles.mockResolvedValue({ deleted: [] });
  });

  it("re-resolves the site id once when the cached one is gone", async () => {
    // The site is looked up by name: "old" until it is deleted and recreated.
    let recreated = false;
    client.getSiteByName.mockImplementation(async () =>
      site(recreated ? "new" : "old"),
    );
    client.deleteFiles.mockImplementation(async (siteId: string) => {
      if (siteId === "old" && recreated) throw new SiteNotFoundError();
      return { deleted: ["a.md"], notFound: [] };
    });

    const publisher = new Publisher({} as any, settings);
    await publisher.publishBatch({ filesToDelete: ["a.md"] });

    recreated = true;
    await publisher.publishBatch({ filesToDelete: ["a.md"] });

    expect(client.deleteFiles.mock.calls.map((c) => c[0])).toEqual([
      "old",
      "old",
      "new",
    ]);
  });

  it("does not retry forever when the site really is gone", async () => {
    client.getSiteByName.mockResolvedValue(site("old"));
    client.deleteFiles.mockRejectedValue(new SiteNotFoundError());

    const publisher = new Publisher({} as any, settings);
    await expect(
      publisher.publishBatch({ filesToDelete: ["a.md"] }),
    ).rejects.toThrow(SiteNotFoundError);
    expect(client.deleteFiles).toHaveBeenCalledTimes(2);
  });

  it("explains how to recover when the site was deleted and not recreated", async () => {
    let deleted = false;
    client.getSiteByName.mockImplementation(async () =>
      deleted ? null : site("old"),
    );
    client.deleteFiles.mockImplementation(async () => {
      if (deleted) throw new SiteNotFoundError();
      return { deleted: ["a.md"], notFound: [] };
    });

    const publisher = new Publisher({} as any, settings);
    await publisher.publishBatch({ filesToDelete: ["a.md"] });
    deleted = true;
    await expect(
      publisher.publishBatch({ filesToDelete: ["a.md"] }),
    ).rejects.toThrow(/was not found\. Create it on Flowershow first/);
  });
});

describe("Publisher: site that syncs from GitHub", () => {
  const githubSite = {
    site: {
      id: "s1",
      projectName: "my-vault",
      url: "https://s1.example.test",
      ghRepository: "alice/notes",
      ghBranch: "main",
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    client.getUserInfo.mockResolvedValue({ username: "alice" });
    client.syncFiles.mockResolvedValue({ deleted: [] });
    client.deleteFiles.mockResolvedValue({ deleted: ["a.md"], notFound: [] });
  });

  it("asks first, and publishes nothing if refused", async () => {
    client.getSiteByName.mockResolvedValue(githubSite);
    const confirm = vi.fn().mockResolvedValue(false);
    const publisher = new Publisher({} as any, settings, {
      confirmGithubSync: confirm,
    });

    await expect(
      publisher.publishBatch({ filesToDelete: ["a.md"] }),
    ).rejects.toBeInstanceOf(FlowershowError);
    expect(confirm).toHaveBeenCalledWith({
      repository: "alice/notes",
      branch: "main",
    });
    expect(client.deleteFiles).not.toHaveBeenCalled();
    expect(client.allowGithubSyncOverwrite).not.toHaveBeenCalled();
  });

  it("publishes once confirmed, and asks only once", async () => {
    client.getSiteByName.mockResolvedValue(githubSite);
    const confirm = vi.fn().mockResolvedValue(true);
    const publisher = new Publisher({} as any, settings, {
      confirmGithubSync: confirm,
    });

    await publisher.publishBatch({ filesToDelete: ["a.md"] });
    await publisher.publishBatch({ filesToDelete: ["a.md"] });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(client.deleteFiles).toHaveBeenCalledTimes(2);
    // Tells the server the user chose to publish over GitHub sync
    expect(client.allowGithubSyncOverwrite).toHaveBeenCalledTimes(1);
    expect(client.allowGithubSyncOverwrite.mock.invocationCallOrder[0]).toBeLessThan(
      client.deleteFiles.mock.invocationCallOrder[0],
    );
  });

  it("does not ask for a site without GitHub, but notices a later connection", async () => {
    client.getSiteByName.mockResolvedValue(site("s1"));
    const confirm = vi.fn().mockResolvedValue(false);
    const publisher = new Publisher({} as any, settings, {
      confirmGithubSync: confirm,
    });

    await publisher.publishBatch({ filesToDelete: ["a.md"] });
    expect(confirm).not.toHaveBeenCalled();

    client.getSiteByName.mockResolvedValue(githubSite);
    await expect(
      publisher.publishBatch({ filesToDelete: ["a.md"] }),
    ).rejects.toBeInstanceOf(FlowershowError);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(client.deleteFiles).toHaveBeenCalledTimes(1);
  });
});
