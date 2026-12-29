const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { app } = require("electron");
const logger = require("./logger");

// macOS-only updater. electron-updater can't be used on the Mac: it needs a
// latest-mac.yml + .zip feed AND an Apple-signed app (Squirrel.Mac rejects
// unsigned updates), and this agent is distributed as an unsigned .dmg from
// GitHub Releases. So this does what install-mac.sh does, from inside the
// app: read the latest release, download its .dmg, and hand off to a small
// detached shell script that waits for this process to quit, swaps the .app
// in place and starts it again. Files downloaded by the app itself never get
// the quarantine flag, so the new version opens without any Gatekeeper
// prompt.

const RELEASE_API = "https://api.github.com/repos/techadvertisers360-lgtm/advertisers-desktop/releases/latest";
const DMG_ASSET = "Advertiser360Agent-Mac.dmg";
const BUNDLE_ID = "com.advertisers360.desktop-agent";

let installing = false;

function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

async function fetchLatestRelease() {
  const res = await fetch(RELEASE_API, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Advertisers360-Agent" },
  });
  if (!res.ok) throw new Error(`release lookup failed with status ${res.status}`);
  const body = await res.json();
  const asset = (body.assets || []).find((a) => a.name === DMG_ASSET);
  if (!body.tag_name || !asset) throw new Error("latest release has no Mac .dmg");
  return { version: body.tag_name.replace(/^v/, ""), dmgUrl: asset.browser_download_url };
}

// The running bundle, e.g. /Applications/Advertisers360 Agent.app
// (process.execPath is <bundle>/Contents/MacOS/<name>).
function currentAppBundle() {
  const bundle = path.resolve(process.execPath, "..", "..", "..");
  return bundle.endsWith(".app") ? bundle : null;
}

const INSTALL_SCRIPT = `#!/bin/bash
# args: <pid to wait for> <dmg> <app bundle> <bundle id> <log file>
PID="$1"; DMG="$2"; APP="$3"; BUNDLE_ID="$4"; LOG="$5"
exec >>"$LOG" 2>&1
echo "[mac-update] $(date) installing from $DMG into $APP"
for i in $(seq 1 60); do kill -0 "$PID" 2>/dev/null || break; sleep 1; done
MNT="$(hdiutil attach -nobrowse -noautoopen -readonly "$DMG" | grep -o '/Volumes/.*' | head -1)"
NEW="$MNT/$(basename "$APP")"
if [ -n "$MNT" ] && [ -d "$NEW" ]; then
  rm -rf "$APP.old"
  if mv "$APP" "$APP.old" && cp -R "$NEW" "$APP"; then
    rm -rf "$APP.old"
    xattr -dr com.apple.quarantine "$APP" || true
    codesign --force --deep --sign - "$APP" || true
    # A new build has a new signature, so macOS's old Screen Recording entry
    # no longer matches it but can still LOOK switched on. Clear it so the
    # agent gets a clean, normal permission prompt on its first capture.
    tccutil reset ScreenCapture "$BUNDLE_ID" || true
    echo "[mac-update] installed"
  else
    echo "[mac-update] could not replace the app (no write access?) - keeping the old version"
    rm -rf "$APP"; mv "$APP.old" "$APP"
  fi
else
  echo "[mac-update] could not open the downloaded image"
fi
[ -n "$MNT" ] && hdiutil detach "$MNT" -quiet
rm -f "$DMG"
open "$APP"
`;

async function downloadAndInstall(release) {
  const bundle = currentAppBundle();
  if (!bundle) {
    logger.write("[mac-updater] not running from an .app bundle — skipping install");
    installing = false;
    return;
  }
  try {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a360-update-"));
    const dmgPath = path.join(tmpDir, DMG_ASSET);
    logger.write(`[mac-updater] downloading v${release.version}`);
    const res = await fetch(release.dmgUrl, { headers: { "User-Agent": "Advertisers360-Agent" } });
    if (!res.ok || !res.body) throw new Error(`download failed with status ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dmgPath));

    const scriptPath = path.join(tmpDir, "install.sh");
    fs.writeFileSync(scriptPath, INSTALL_SCRIPT, { mode: 0o755 });
    const logFile = path.join(app.getPath("userData"), "logs", "agent.log");
    const child = spawn("/bin/bash", [scriptPath, String(process.pid), dmgPath, bundle, BUNDLE_ID, logFile], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    logger.write(`[mac-updater] v${release.version} downloaded — restarting to install`);
    setTimeout(() => app.exit(0), 1000);
  } catch (err) {
    logger.write(`[mac-updater] update failed: ${err.message}`);
    installing = false;
  }
}

// Same contract as updater.checkForUpdates(): "updated" | "already_current"
// | null (unknown, e.g. offline). On "updated" the download + install keeps
// running in the background and the app restarts itself once it's ready, so
// the caller can still ack the request before that happens.
async function checkForUpdates() {
  if (!app.isPackaged) return null;
  if (installing) return "updated";
  try {
    const release = await fetchLatestRelease();
    if (compareVersions(release.version, app.getVersion()) <= 0) {
      logger.write("[mac-updater] already on the latest version");
      return "already_current";
    }
    logger.write(`[mac-updater] v${release.version} available (running v${app.getVersion()})`);
    installing = true;
    downloadAndInstall(release);
    return "updated";
  } catch (err) {
    logger.write(`[mac-updater] check failed: ${err.message}`);
    return null;
  }
}

module.exports = { checkForUpdates, BUNDLE_ID };
