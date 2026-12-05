import { describe, it, expect, vi, beforeEach } from "vitest";

const client = vi.hoisted(() => ({
  getUserInfo: vi.fn(),
  getSiteByName: vi.fn(),
  deleteFiles: vi.fn(),
  syncFiles: vi.fn(),
  publishFiles: vi.fn(),
  uploadToR2: vi.fn(),
  getSiteStatus: vi.fn(),
}));

vi.mock("./settings", () => ({ API_URL: "https://example.test" }));
vi.mock("./FlowershowClient", async (importActual) => ({
  ...(await importActual<typeof import("./FlowershowClient")>()),
  FlowershowClient: vi.fn(() => client),
}));

import Publisher from "./Publisher";
import { SiteNotFoundError } from "./FlowershowClient";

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
