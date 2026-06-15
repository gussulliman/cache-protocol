// Copies the version-controlled pre-commit hook into the Husky-managed
// .husky/ directory. Run automatically by the root package.json `prepare`
// script (after `husky` has set core.hooksPath), so a fresh `npm install` at
// the repo root both installs Husky and activates the hook.
//
// Kept as a tiny Node script (rather than a shell `cp`) so it works the same on
// macOS, Linux, and Windows, and so the source of truth stays in
// tools/git-hooks/pre-commit.sh under normal version control.
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..", "..");
const src = path.join(root, "tools", "git-hooks", "pre-commit.sh");
const destDir = path.join(root, ".husky");
const dest = path.join(destDir, "pre-commit");

try {
  if (!fs.existsSync(destDir)) {
    // Husky didn't initialise (e.g. CI install with --omit=dev). Nothing to do.
    process.exit(0);
  }
  fs.copyFileSync(src, dest);
  try {
    fs.chmodSync(dest, 0o755);
  } catch {
    // chmod can fail on some filesystems; Husky invokes the hook via `sh`
    // regardless, so the exec bit is not strictly required.
  }
  console.log("husky: installed pre-commit hook from tools/git-hooks/pre-commit.sh");
} catch (err) {
  // Never fail the install over hook setup.
  console.warn("husky: could not install pre-commit hook:", err.message);
}
