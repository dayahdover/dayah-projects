// Install (or remove) a LaunchAgent so the pet starts at login and
// respawns if it dies. Run via:
//   npm run pet:install     — write the plist + load it (pet stays running)
//   npm run pet:uninstall   — unload + delete the plist
import { writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(__dirname, "..", "..");
// The real Electron binary — the .bin/electron shim needs `node`, which
// launchd's bare PATH doesn't have.
const electronBin = join(repoRoot, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
const mainPath = join(__dirname, "main.mjs");
const agentsDir = join(homedir(), "Library", "LaunchAgents");
const plistPath = join(agentsDir, "com.claude-pet.plist");
const label = "com.claude-pet";

const uninstall = process.argv.includes("--uninstall");
const uid = process.getuid();

if (uninstall) {
  try { execFileSync("launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" }); } catch {}
  if (existsSync(plistPath)) rmSync(plistPath);
  console.log("Claude Pet launch agent removed. (A running pet keeps running until quit.)");
} else {
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${electronBin}</string>
    <string>${mainPath}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>/tmp/claude-pet.log</string>
  <key>StandardErrorPath</key><string>/tmp/claude-pet.log</string>
</dict>
</plist>
`;
  if (!existsSync(agentsDir)) mkdirSync(agentsDir, { recursive: true });
  writeFileSync(plistPath, plist);
  try { execFileSync("launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" }); } catch {}
  // bootout is async — the old job can still be draining, so retry bootstrap
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      execFileSync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], { stdio: "pipe" });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      execFileSync("sleep", ["1"]);
    }
  }
  if (lastError) throw lastError;
  console.log("Claude Pet installed as a launch agent — she starts at login and respawns if she dies.");
}
