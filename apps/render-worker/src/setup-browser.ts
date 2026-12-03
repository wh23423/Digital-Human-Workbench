import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ensureBrowserOnEDrive } from './browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../');
dotenv.config({ path: path.join(repoRoot, '.env') });

const runtimeRoot = process.env.RUNTIME_ROOT || path.join(repoRoot, 'runtime');
const browsersDir = process.env.BROWSERS_DIR || path.join(runtimeRoot, 'browsers');

ensureBrowserOnEDrive(browsersDir)
  .then((exe) => {
    console.log(`Browser ready at: ${exe}`);
    process.exit(0);
  })
  .catch((err) => {
    console.error('Failed to setup browser:', err);
    process.exit(1);
  });
