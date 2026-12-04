import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-v105-'));
process.env.RUNTIME_ROOT = tmpRuntime;
process.env.DATA_DIR = path.join(tmpRuntime, 'data');
process.env.STORAGE_DIR = path.join(tmpRuntime, 'storage');
process.env.TEMP_DIR = path.join(tmpRuntime, 'temp');
process.env.DISABLE_LOCAL_AUTH = 'true';

const { createApp } = await import('../dist/index.js');
const { createZipBuffer, extractZipBuffer } = await import('../dist/zip-util.js');
const { detectBestPython, probePythonVersionOnly } = await import('../dist/python-runtime.js');
const { db } = await import('../dist/db.js');
const { resolveStoragePath } = await import('../dist/storage.js');

const app = createApp();
let server;
let baseUrl = '';

function makeMinimalWav(durationSamples = 4000, sampleRate = 16000) {
  const dataSize = durationSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpRuntime, { recursive: true, force: true });
});

test('1. /health exposes opaque instanceId without leaking filesystem paths', async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.match(body.instanceId, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(body).includes(tmpRuntime), false);
});

test('2. Breeze local paths rescan & manual binding validate model completeness', async () => {
  const badRes = await fetch(`${baseUrl}/api/breeze/local-paths`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ breezeModelDir: path.join(tmpRuntime, 'nonexistent') }),
  });
  assert.equal(badRes.status, 400);

  // Create a synthetic valid Breeze model dir (config.json + >1MB model.safetensors)
  const fakeModelDir = path.join(tmpRuntime, 'custom-breeze-model');
  fs.mkdirSync(fakeModelDir, { recursive: true });
  fs.writeFileSync(path.join(fakeModelDir, 'config.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(fakeModelDir, 'model.safetensors'), Buffer.alloc(1024 * 1024 + 64));

  const okRes = await fetch(`${baseUrl}/api/breeze/local-paths`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ breezeModelDir: fakeModelDir }),
  });
  assert.equal(okRes.status, 200);
  const st = await okRes.json();
  assert.equal(st.modelDownloaded, true);
  assert.equal(st.modelDir, fakeModelDir);

  const rescanRes = await fetch(`${baseUrl}/api/breeze/rescan`, { method: 'POST' });
  assert.equal(rescanRes.status, 200);
  const rescanSt = await rescanRes.json();
  assert.equal(rescanSt.modelDownloaded, true);
});

test('3. Python probe uses --version (never -version) and EnvDoctor checks DSP packages', async () => {
  const best = await detectBestPython({ preferDspReady: true });
  if (best) {
    const verOnly = await probePythonVersionOnly(best.command, best.argsPrefix);
    assert.equal(verOnly.ok, true);
    assert.match(verOnly.version, /^Python \d+\.\d+\.\d+/);
  }
  const res = await fetch(`${baseUrl}/api/system/env-check`);
  assert.equal(res.status, 200);
  const report = await res.json();
  const pyItem = report.items.find((i) => i.key === 'python_kaikou_dsp');
  assert.ok(pyItem, 'python_kaikou_dsp check item should exist');
  if (best && best.supported && best.dspReady) {
    assert.equal(pyItem.status, 'pass');
  }
});

test('4. Multi-scene saved voice + .dhvoice.zip export/import round-trip + ZIP Slip rejection', async () => {
  // Insert 3 synthetic WAV assets
  const now = new Date().toISOString();
  const sceneDefs = [
    { sceneKey: 'chat', label: '日常聊天', assetId: 'ast_v105_chat', refText: '周末去菜市场买草莓。' },
    { sceneKey: 'explain', label: '知识讲解', assetId: 'ast_v105_explain', refText: '冬天的早上玻璃会起雾。' },
    { sceneKey: 'en_num', label: '中英数字', assetId: 'ast_v105_en', refText: '导出 4K 视频写一个 Python 脚本。' },
  ];
  const wavBuf = makeMinimalWav();
  for (const sc of sceneDefs) {
    const storageKey = `projects/proj_default/assets/${sc.assetId}.wav`;
    const full = resolveStoragePath(storageKey);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, wavBuf);
    db.prepare(
      `INSERT INTO assets (id, project_id, kind, name, mime_type, storage_key, sha256, size_bytes, duration_ms, status, created_at)
       VALUES (?, 'proj_default', 'audio', ?, 'audio/wav', ?, 'abc', ?, 250, 'ready', ?)`,
    ).run(sc.assetId, `${sc.sceneKey}.wav`, storageKey, wavBuf.length, now);
  }

  // Save 3-scene voice pack
  const saveRes = await fetch(`${baseUrl}/api/kaikou/voices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId: 'proj_default',
      name: '测试多情景音色',
      sceneLabel: '日常聊天',
      refAssetId: 'ast_v105_chat',
      refText: '周末去菜市场买草莓。',
      sceneRefs: sceneDefs.map((s) => ({
        sceneKey: s.sceneKey,
        label: s.label,
        refAssetId: s.assetId,
        refText: s.refText,
      })),
    }),
  });
  assert.equal(saveRes.status, 201);
  const saved = (await saveRes.json()).voice;
  assert.equal(saved.sceneRefs.length, 3);

  // Export .dhvoice.zip
  const zipRes = await fetch(`${baseUrl}/api/kaikou/voices/${saved.id}/export?format=zip`);
  assert.equal(zipRes.status, 200);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  const extracted = extractZipBuffer(zipBuf);
  const names = extracted.map((e) => e.name);
  assert.ok(names.includes('voice-pack.json'));
  assert.ok(names.includes('refs/chat/ref.wav'));
  assert.ok(names.includes('refs/explain/ref.wav'));
  assert.ok(names.includes('refs/en_num/ref.wav'));
  assert.ok(names.includes('refs/en_num/ref.txt'));

  // Export single WAV
  const wavRes = await fetch(`${baseUrl}/api/kaikou/voices/${saved.id}/export?format=wav`);
  assert.equal(wavRes.status, 200);
  const dlWav = Buffer.from(await wavRes.arrayBuffer());
  assert.equal(dlWav.subarray(0, 4).toString('ascii'), 'RIFF');

  // Import .dhvoice.zip back
  const importRes = await fetch(`${baseUrl}/api/kaikou/voices/import?projectId=proj_default`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: zipBuf,
  });
  assert.equal(importRes.status, 201);
  const imported = (await importRes.json()).voice;
  assert.equal(imported.name, '测试多情景音色');
  assert.equal(imported.sceneRefs.length, 3);
  assert.notEqual(imported.id, saved.id);

  // Verify ZIP Slip protection
  assert.throws(
    () => createZipBuffer([{ name: '../evil.txt', data: Buffer.from('bad') }]),
    /Unsafe traversal/,
  );
});
