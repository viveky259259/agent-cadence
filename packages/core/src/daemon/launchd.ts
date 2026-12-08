import path from "node:path";

export interface LaunchdPlistOptions {
  label?: string;
  nodeExecutable?: string;
  cliScriptPath: string;
  dataDir: string;
  logDir?: string;
  port?: number;
  environment?: Record<string, string>;
}

function escapeXml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Generates a macOS `launchd` user agent plist for running the `agents-clock`
 * daemon persistently across restarts and sleep/wake cycles.
 */
export function generateLaunchdPlist(opts: LaunchdPlistOptions): string {
  const label = opts.label ?? "com.agentsclock.daemon";
  const nodeBin = opts.nodeExecutable ?? process.execPath;
  const logDir = opts.logDir ?? path.join(opts.dataDir, "logs");
  const args = [
    nodeBin,
    opts.cliScriptPath,
    "daemon",
    "start",
    "--data-dir",
    opts.dataDir,
    "--port",
    String(opts.port ?? 4873),
  ];

  const envEntries = Object.entries(opts.environment ?? {})
    .map(
      ([k, v]) =>
        `      <key>${escapeXml(k)}</key>\n      <string>${escapeXml(v)}</string>`
    )
    .join("\n");

  const envBlock = envEntries
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries}\n  </dict>\n`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(path.join(logDir, "daemon.stdout.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(path.join(logDir, "daemon.stderr.log"))}</string>
${envBlock}</dict>
</plist>
`;
}
