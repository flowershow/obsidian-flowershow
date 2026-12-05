import { describe, expect, it, vi } from "vitest";

// settings.ts reads the API URL at import time (set by esbuild in builds)
vi.hoisted(() => {
  process.env.FLOWERSHOW_API_URL = "https://api.test";
});

import Publisher from "./Publisher";
import { FlowershowError } from "./utils";

function makePublisher(
  site: { ghRepository?: string | null; ghBranch?: string | null },
  confirmGithubSync?: (info: {
    repository: string;
    branch: string | null;
  }) => Promise<boolean>,
) {
  const publisher = new Publisher(
    {} as any,
    {
      flowershowToken: "fs_pat_test",
      siteName: "my-site",
      rootDir: "",
      excludePatterns: [],
    } as any,
    { confirmGithubSync },
  );
  const client = {
    getUserInfo: vi.fn().mockResolvedValue({ username: "alice" }),
    getSiteByName: vi.fn().mockResolvedValue({
      site: { id: "site-1", url: "https://x.flowershow.me", ...site },
    }),
    deleteFiles: vi
      .fn()
      .mockResolvedValue({ deleted: ["note.md"], notFound: [] }),
    // Dry-run sync used while waiting for deletion: nothing left on the site
    syncFiles: vi.fn().mockResolvedValue({ deleted: [] }),
  };
  (publisher as any).client = client;
  return { publisher, client };
}

describe("Publisher: GitHub-synced site warning", () => {
  it("asks before publishing to a GitHub-synced site, and stops if refused", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const { publisher, client } = makePublisher(
      { ghRepository: "alice/notes", ghBranch: "main" },
      confirm,
    );

    await expect(
      publisher.publishBatch({ filesToDelete: ["note.md"] }),
    ).rejects.toBeInstanceOf(FlowershowError);

    expect(confirm).toHaveBeenCalledWith({
      repository: "alice/notes",
      branch: "main",
    });
    expect(client.deleteFiles).not.toHaveBeenCalled();
  });

  it("publishes once confirmed, and asks only once per session", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const { publisher, client } = makePublisher(
      { ghRepository: "alice/notes", ghBranch: "main" },
      confirm,
    );

    await publisher.publishBatch({ filesToDelete: ["note.md"] });
    await publisher.publishBatch({ filesToDelete: ["note.md"] });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(client.deleteFiles).toHaveBeenCalledTimes(2);
  });

  it("does not ask for a site without a GitHub connection", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const { publisher, client } = makePublisher(
      { ghRepository: null, ghBranch: null },
      confirm,
    );

    await publisher.publishBatch({ filesToDelete: ["note.md"] });

    expect(confirm).not.toHaveBeenCalled();
    expect(client.deleteFiles).toHaveBeenCalledTimes(1);
  });

  it("re-reads the site on each publish, so a new GitHub connection is noticed", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const { publisher, client } = makePublisher(
      { ghRepository: null, ghBranch: null },
      confirm,
    );
    await publisher.publishBatch({ filesToDelete: ["note.md"] });

    client.getSiteByName.mockResolvedValue({
      site: {
        id: "site-1",
        url: "https://x.flowershow.me",
        ghRepository: "alice/notes",
        ghBranch: "main",
      },
    });
    await expect(
      publisher.publishBatch({ filesToDelete: ["note.md"] }),
    ).rejects.toBeInstanceOf(FlowershowError);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(client.deleteFiles).toHaveBeenCalledTimes(1);
  });
});
