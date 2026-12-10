import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { inflateRawSync } from 'zlib';
import { createScreenshotsArchive } from '../utils/screenshotArchive.js';

async function readZipEntries(archivePath) {
  const archive = await readFile(archivePath);
  const entries = new Map();
  let offset = 0;

  while (archive.readUInt32LE(offset) === 0x04034B50) {
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = archive.subarray(nameStart, nameStart + nameLength).toString('utf8');
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, inflateRawSync(compressed));
    offset = dataStart + compressedSize;
  }

  assert.equal(archive.readUInt32LE(offset), 0x02014B50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054B50);
  return entries;
}

test('archives current screenshots with UTF-8 names and source folders', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'screenshot-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const screenshots = path.join(root, 'screenshots');
  const aiScreenshots = path.join(root, 'ai_screenshots');
  await mkdir(screenshots);
  await mkdir(aiScreenshots);
  const regularPath = path.join(screenshots, 'запрос 09 12 2026.png');
  const aiPath = path.join(aiScreenshots, 'запрос 09 12 2026 ИИ.png');
  await writeFile(regularPath, Buffer.from([0, 1, 2, 3, 255]));
  await writeFile(aiPath, 'ai screenshot');

  const archivePath = await createScreenshotsArchive(path.join(root, 'archives'), [regularPath, aiPath, regularPath], 'google');
  assert.match(path.basename(archivePath), /^screenshots_google_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.zip$/);

  const entries = await readZipEntries(archivePath);
  assert.deepEqual([...entries.keys()].sort(), [
    'ai_screenshots/запрос 09 12 2026 ИИ.png',
    'screenshots/запрос 09 12 2026.png'
  ]);
  assert.deepEqual(entries.get('screenshots/запрос 09 12 2026.png'), Buffer.from([0, 1, 2, 3, 255]));
  assert.equal(entries.get('ai_screenshots/запрос 09 12 2026 ИИ.png').toString(), 'ai screenshot');
});

test('does not create an empty archive', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'screenshot-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await createScreenshotsArchive(path.join(root, 'archives'), []), null);
});
