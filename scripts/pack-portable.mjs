import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outBase = path.join(repoRoot, 'dist-portable');
const bundleName = 'DigitalHumanWorkbench-win64';
const bundleDir = path.join(outBase, bundleName);
const zipName = 'DigitalHumanWorkbench-v1.0.5-win64-portable.zip';
const zipPath = path.join(outBase, zipName);

function findHostBinary(tool) {
  const exeName = `${tool}.exe`;
  const envKey = tool === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const candidates = [
    process.env[envKey]?.trim() || '',
    path.join(os.homedir(), '.local', 'bin', exeName),
  ].filter(Boolean);

  try {
    const out = execFileSync('where.exe', [exeName], { encoding: 'utf8' });
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) candidates.push(trimmed);
    }
  } catch {
    // ignore if not in PATH
  }

  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    // Reject tiny Chocolatey/Scoop shim executables (< 5 MB); real static ffmpeg/ffprobe is 50-150 MB
    const size = fs.statSync(c).size;
    if (size < 5 * 1024 * 1024) {
      console.warn(`[pack] Skipping small shim binary (${(size / 1024).toFixed(1)} KB): ${c}`);
      continue;
    }
    return c;
  }
  throw new Error(
    `Missing ${exeName} for portable bundle. Install FFmpeg or set ${envKey}.`,
  );
}

const launcherExe = path.join(
  repoRoot,
  'apps/launcher/target/release/digital-human-workbench.exe',
);
if (!fs.existsSync(launcherExe)) {
  throw new Error(`Missing launcher binary: ${launcherExe}. Run cargo build --release first.`);
}
const webDist = path.join(repoRoot, 'apps/web/dist');
if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  throw new Error(`Missing web dist: ${webDist}. Run pnpm run build first.`);
}

console.log('[pack] Cleaning dist-portable...');
fs.rmSync(bundleDir, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(bundleDir, { recursive: true });

// 1. Copy Rust launcher exe (ASCII filename for universal Windows ZIP compatibility)
fs.copyFileSync(launcherExe, path.join(bundleDir, 'DigitalHumanWorkbench.exe'));
fs.mkdirSync(path.join(repoRoot, 'dist-exe'), { recursive: true });
try {
  fs.copyFileSync(launcherExe, path.join(repoRoot, 'dist-exe', '数字人工作台.exe'));
} catch (err) {
  console.warn(
    `[pack] Skipped updating dist-exe/数字人工作台.exe (${err instanceof Error ? err.message : String(err)})`,
  );
}
console.log('[pack] Copied DigitalHumanWorkbench.exe');

// 2. Bundle portable Node.js runtime (zero external Node requirement)
const nodeDir = path.join(bundleDir, 'runtime-node');
fs.mkdirSync(nodeDir, { recursive: true });
fs.copyFileSync(process.execPath, path.join(nodeDir, 'node.exe'));
console.log(`[pack] Bundled node.exe (${(fs.statSync(process.execPath).size / 1024 / 1024).toFixed(1)} MB)`);

// 2b. Bundle portable FFmpeg & FFprobe (zero external FFmpeg requirement)
const ffmpegSrc = findHostBinary('ffmpeg');
const ffprobeSrc = findHostBinary('ffprobe');
const ffmpegDir = path.join(bundleDir, 'runtime-ffmpeg');
fs.mkdirSync(ffmpegDir, { recursive: true });
fs.copyFileSync(ffmpegSrc, path.join(ffmpegDir, 'ffmpeg.exe'));
fs.copyFileSync(ffprobeSrc, path.join(ffmpegDir, 'ffprobe.exe'));
console.log(
  `[pack] Bundled ffmpeg.exe (${(fs.statSync(ffmpegSrc).size / 1024 / 1024).toFixed(1)} MB) & ffprobe.exe (${(fs.statSync(ffprobeSrc).size / 1024 / 1024).toFixed(1)} MB)`,
);

// 3. Deploy standalone @dh/api with flat production node_modules (zero symlinks)
const apiTarget = path.join(bundleDir, 'apps', 'api');
fs.mkdirSync(apiTarget, { recursive: true });
const apiPkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'apps/api/package.json'), 'utf8'),
);
const prodDeps = { ...(apiPkg.dependencies || {}) };
delete prodDeps['@dh/shared'];
fs.writeFileSync(
  path.join(apiTarget, 'package.json'),
  JSON.stringify(
    {
      name: apiPkg.name,
      version: apiPkg.version,
      private: true,
      type: 'module',
      main: './dist/index.js',
      dependencies: prodDeps,
    },
    null,
    2,
  ),
  'utf8',
);
console.log('[pack] Installing flat production dependencies for @dh/api...');
execSync('npm install --omit=dev --no-audit --no-fund --loglevel=error', {
  cwd: apiTarget,
  stdio: 'inherit',
});
// Copy @dh/shared directly into node_modules/@dh/shared
const sharedTarget = path.join(apiTarget, 'node_modules', '@dh', 'shared');
fs.mkdirSync(sharedTarget, { recursive: true });
fs.copyFileSync(
  path.join(repoRoot, 'packages/shared/package.json'),
  path.join(sharedTarget, 'package.json'),
);
fs.cpSync(
  path.join(repoRoot, 'packages/shared/dist'),
  path.join(sharedTarget, 'dist'),
  { recursive: true, force: true },
);

// Copy built dist & python scripts into apps/api
fs.cpSync(path.join(repoRoot, 'apps/api/dist'), path.join(apiTarget, 'dist'), {
  recursive: true,
  force: true,
});
fs.cpSync(path.join(repoRoot, 'apps/api/scripts'), path.join(apiTarget, 'scripts'), {
  recursive: true,
  force: true,
});
fs.rmSync(path.join(apiTarget, 'scripts', '__pycache__'), { recursive: true, force: true });

// 3b. Bundle render-worker so step 4 final export works offline.
const workerTarget = path.join(bundleDir, 'apps', 'render-worker');
fs.mkdirSync(workerTarget, { recursive: true });
const workerPkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'apps/render-worker/package.json'), 'utf8'),
);
const workerDeps = { ...(workerPkg.dependencies || {}) };
delete workerDeps['@dh/shared'];
delete workerDeps['@dh/templates'];
fs.writeFileSync(
  path.join(workerTarget, 'package.json'),
  JSON.stringify(
    {
      name: workerPkg.name,
      version: workerPkg.version,
      private: true,
      type: 'module',
      main: './dist/index.js',
      dependencies: workerDeps,
    },
    null,
    2,
  ),
  'utf8',
);
console.log('[pack] Installing flat production dependencies for @dh/render-worker...');
execSync('npm install --omit=dev --no-audit --no-fund --loglevel=error', {
  cwd: workerTarget,
  stdio: 'inherit',
});
for (const pkgName of ['shared', 'templates']) {
  const dest = path.join(workerTarget, 'node_modules', '@dh', pkgName);
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, 'packages', pkgName, 'package.json'),
    path.join(dest, 'package.json'),
  );
  fs.cpSync(path.join(repoRoot, 'packages', pkgName, 'dist'), path.join(dest, 'dist'), {
    recursive: true,
    force: true,
  });
}
fs.cpSync(path.join(repoRoot, 'apps/render-worker/dist'), path.join(workerTarget, 'dist'), {
  recursive: true,
  force: true,
});
console.log('[pack] Copied apps/render-worker');

// 4. Copy built Web UI
const webTarget = path.join(bundleDir, 'apps', 'web', 'dist');
fs.mkdirSync(path.dirname(webTarget), { recursive: true });
fs.cpSync(webDist, webTarget, { recursive: true, force: true });
console.log('[pack] Copied apps/web/dist');

// 5. Copy .env.example & quickstart guide
const envExample = path.join(repoRoot, '.env.example');
if (fs.existsSync(envExample)) {
  fs.copyFileSync(envExample, path.join(bundleDir, '.env.example'));
}
fs.writeFileSync(
  path.join(bundleDir, 'README-QUICKSTART.txt'),
  [
    '数字人工作台 · Windows 绿色便携版 (v1.0.5)',
    '==========================================',
    '1. 请先将整个压缩包解压到任意可写目录（如 D:\\DigitalHumanWorkbench 或桌面文件夹），不要直接在压缩包内双击运行。',
    '2. 双击「DigitalHumanWorkbench.exe」即可启动（已内置 Node.js、FFmpeg/FFprobe、后端 API、渲染工作进程与前端界面，无需单独安装 Node.js 或 FFmpeg）。',
    '3. 所有运行数据、数据库与日志默认保存在本目录下的 runtime\\ 文件夹中，并自动生成本地鉴权与 AES-256-GCM 加密密钥。',
    '4. 首次打开后，可在顶栏点击「环境体检」检查运行环境并一键安装修复，点击「Breeze 云端」或「HeyGen」填入 API Key 开箱创作。',
    '',
  ].join('\r\n'),
  'utf8',
);

// 6. Create portable ZIP via .NET ZipFile (UTF-8 safe, fast, preserves full folder structure)
console.log(`[pack] Creating ${zipName}...`);
execSync(
  `powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${bundleDir}', '${zipPath}', [System.IO.Compression.CompressionLevel]::Optimal, $true)"`,
  { stdio: 'inherit' },
);
const zipMb = (fs.statSync(zipPath).size / 1024 / 1024).toFixed(2);
console.log(`[pack] Done! ${zipPath} (${zipMb} MB)`);
