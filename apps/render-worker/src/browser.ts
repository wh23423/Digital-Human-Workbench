import fs from 'node:fs';
import path from 'node:path';
import { ensureBrowser } from '@remotion/renderer';

function findExecutableInDir(dir: string, targetNames: string[]): string | null {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && targetNames.includes(entry.name.toLowerCase())) {
      return full;
    }
    if (entry.isDirectory()) {
      const found = findExecutableInDir(full, targetNames);
      if (found) return found;
    }
  }
  return null;
}

export async function ensureBrowserOnEDrive(browsersDir: string): Promise<string> {
  fs.mkdirSync(browsersDir, { recursive: true });
  const targetNames =
    process.platform === 'win32'
      ? ['chrome-headless-shell.exe', 'chrome.exe']
      : ['chrome-headless-shell', 'chrome', 'chromium', 'google-chrome'];

  const existing = findExecutableInDir(browsersDir, targetNames);
  if (existing) {
    return existing;
  }

  console.log(`[@dh/render-worker] Downloading Chrome Headless Shell for Remotion...`);
  let lastReportedPct = -1;
  const result = await ensureBrowser({
    onBrowserDownload: () => ({
      version: null,
      onProgress: ({ percent }) => {
        const pct = Math.round(percent * 100);
        if (pct % 25 === 0 && pct !== lastReportedPct) {
          lastReportedPct = pct;
          process.stdout.write(`  browser download: ${pct}%\n`);
        }
      },
    }),
  });

  if (!('path' in result) || !result.path) {
    throw new Error('ensureBrowser() did not return a browser executable path');
  }

  const normalizedResult = path.resolve(result.path);
  const normalizedTargetDir = path.resolve(browsersDir);

  if (normalizedResult.toLowerCase().startsWith(normalizedTargetDir.toLowerCase())) {
    return normalizedResult;
  }

  // Persist downloaded browser inside configured browsersDir so restarts reuse it
  const sourceDir = path.dirname(normalizedResult);
  const folderName = path.basename(sourceDir);
  const destDir = path.join(normalizedTargetDir, folderName);
  fs.cpSync(sourceDir, destDir, { recursive: true, force: true });

  const exeName = path.basename(normalizedResult);
  const finalExe = path.join(destDir, exeName);
  console.log(`\n[@dh/render-worker] Browser persisted to ${finalExe}`);
  return finalExe;
}
