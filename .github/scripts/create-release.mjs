import { execSync } from "child_process";
import { appendFileSync, readFileSync } from "fs";

const { version } = JSON.parse(readFileSync("./package.json", "utf8"));

const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const succeeds = (cmd) => {
  try {
    execSync(cmd, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const assets = "main.js manifest.json styles.css";

if (!succeeds(`git rev-parse --verify --quiet "refs/tags/${version}"`)) {
  // Create and push git tag, then a draft GitHub release with build artifacts
  execSync(`git tag ${version}`);
  execSync(`git push origin ${version}`);
  execSync(`gh release create "${version}" --title="${version}" --draft ${assets}`, {
    stdio: "inherit",
  });
} else if (run(`git rev-parse "${version}^{commit}"`) === run("git rev-parse HEAD")) {
  // Re-run of the release commit (e.g. after a failed attest step): finish the
  // release with this build so the attested files are the uploaded ones.
  if (succeeds(`gh release view "${version}"`)) {
    execSync(`gh release upload "${version}" --clobber ${assets}`, { stdio: "inherit" });
  } else {
    execSync(`gh release create "${version}" --title="${version}" --draft ${assets}`, {
      stdio: "inherit",
    });
  }
} else {
  // Non-version commit: this version was released from an earlier commit
  console.log(`Tag ${version} already exists, nothing to release`);
  process.exit(0);
}

// Tell later workflow steps which version was released, so they attest its assets
if (process.env.GITHUB_ENV) {
  appendFileSync(process.env.GITHUB_ENV, `RELEASED_VERSION=${version}\n`);
}

console.log(`Released version ${version}`);
