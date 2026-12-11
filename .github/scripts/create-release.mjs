import { execSync } from "child_process";
import { appendFileSync, readFileSync } from "fs";

const { version } = JSON.parse(readFileSync("./package.json", "utf8"));

// Check if this tag already exists to avoid duplicate releases on non-version commits
try {
  execSync(`git rev-parse ${version}`, { stdio: "ignore" });
  console.log(`Tag ${version} already exists, nothing to release`);
  process.exit(0);
} catch {
  // Tag doesn't exist, proceed with release
}

// Create and push git tag
execSync(`git tag ${version}`);
execSync(`git push origin ${version}`);

// Create draft GitHub release with build artifacts
execSync(
  `gh release create "${version}" --title="${version}" --draft main.js manifest.json styles.css`,
  { stdio: "inherit" }
);

// Tell later workflow steps which version was released, so they attest its assets
if (process.env.GITHUB_ENV) {
  appendFileSync(process.env.GITHUB_ENV, `RELEASED_VERSION=${version}\n`);
}

console.log(`Released version ${version}`);
