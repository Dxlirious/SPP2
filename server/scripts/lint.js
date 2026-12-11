const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

function collectJsFiles(dir, result = []) {
  if (!fs.existsSync(dir)) {
    return result;
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      collectJsFiles(fullPath, result);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      result.push(fullPath);
    }
  }

  return result;
}

const errors = [];

const jsFiles = [
  ...collectJsFiles(path.join(serverRoot, "src")),
  ...collectJsFiles(path.join(serverRoot, "tests")),
  ...collectJsFiles(path.join(serverRoot, "scripts")),
  ...collectJsFiles(path.join(repoRoot, "client"))
];

for (const filePath of jsFiles) {
  try {
    execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
  } catch (err) {
    errors.push(`Syntax error in ${path.relative(repoRoot, filePath)}:\n${err.stderr}`);
  }

  const content = fs.readFileSync(filePath, "utf8");
  const relPath = path.relative(serverRoot, filePath).replace(/\\/g, "/");
  const isLintScript = path.resolve(filePath) === __filename;

  if (!isLintScript && /\bdebugger\b/.test(content)) {
    errors.push(`Forbidden debugger statement in ${relPath}`);
  }

  if (!isLintScript && /\beval\s*\(/.test(content)) {
    errors.push(`Forbidden eval() call in ${relPath}`);
  }

  if (relPath.startsWith("src/") && /\bconsole\.(log|error|warn|info|debug)\s*\(/.test(content)) {
    errors.push(`Use structured logger instead of console.* in ${relPath}`);
  }
}

try {
  JSON.parse(fs.readFileSync(path.join(serverRoot, "package.json"), "utf8"));
} catch (err) {
  errors.push(`Invalid JSON in server/package.json: ${err.message}`);
}

if (errors.length > 0) {
  console.error("Lint checks failed:\n" + errors.join("\n"));
  process.exit(1);
}

console.log(`Lint passed for ${jsFiles.length} JS files.`);
