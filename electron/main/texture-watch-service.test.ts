import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import type { TextureWatchUpdate } from '../../src/shared/types/liveTexture.ts'
import {
  extractModelTextureFile,
  readPngInfo,
  resolvePreviewModelPath,
  TextureWatchService,
} from './texture-watch-service.ts'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const OTHER_ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

function pngHeaderWithSize(width: number, height: number): Buffer {
  const png = Buffer.from(ONE_PIXEL_PNG)
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  return png
}

async function waitFor(
  updates: TextureWatchUpdate[],
  predicate: (update: TextureWatchUpdate) => boolean,
  timeoutMs = 3_000,
): Promise<TextureWatchUpdate> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const match = updates.find(predicate)
    if (match) return match
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for texture update. Saw: ${JSON.stringify(updates)}`)
}

test('reads PNG dimensions and rejects a partial save', () => {
  assert.deepEqual(readPngInfo(ONE_PIXEL_PNG), { width: 1, height: 1 })
  assert.throws(
    () => readPngInfo(ONE_PIXEL_PNG.subarray(0, 24)),
    /invalid PNG header|incomplete PNG file/,
  )
  const damaged = Buffer.from(ONE_PIXEL_PNG)
  damaged[41] ^= 1
  assert.throws(() => readPngInfo(damaged), /damaged PNG file/)
})

test('resolves workspace and served preview model paths without allowing relative traversal', () => {
  const workspaceDir = resolve(tmpdir(), 'modly-texture-workspace')
  const importedModel = resolve(tmpdir(), 'imported models', 'bunny.glb')

  assert.equal(
    resolvePreviewModelPath(workspaceDir, '/workspace/Default/bunny%20rabbit.glb'),
    join(workspaceDir, 'Default', 'bunny rabbit.glb'),
  )
  assert.equal(
    resolvePreviewModelPath(
      workspaceDir,
      `/optimize/serve-file?path=${encodeURIComponent(importedModel)}`,
    ),
    importedModel,
  )
  assert.equal(
    resolvePreviewModelPath(
      workspaceDir,
      '/optimize/serve-file?path=Workflows%2Fbunny.glb',
    ),
    join(workspaceDir, 'Workflows', 'bunny.glb'),
  )

  assert.throws(
    () => resolvePreviewModelPath(workspaceDir, '/workspace/%2e%2e%2Fsecret.glb'),
    /model path could not be read/i,
  )
  assert.throws(
    () => resolvePreviewModelPath(
      workspaceDir,
      '/optimize/serve-file?path=..%2Fsecret.glb',
    ),
    /model path could not be read/i,
  )
})

test('creates the default numbered texture beside the previewed model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modly-texture-extract-'))
  const modelPath = join(dir, 'bunny.glb')

  try {
    await writeFile(modelPath, Buffer.from('model'))
    const extracted = await extractModelTextureFile(modelPath, 0, ONE_PIXEL_PNG)

    assert.deepEqual(extracted, {
      filePath: join(dir, 'bunny-texture-0.png'),
      fileName: 'bunny-texture-0.png',
      width: 1,
      height: 1,
      reused: false,
    })
    assert.deepEqual(await readFile(extracted.filePath), ONE_PIXEL_PNG)

    const second = await extractModelTextureFile(modelPath, 2, OTHER_ONE_PIXEL_PNG)
    assert.equal(second.filePath, join(dir, 'bunny-texture-2.png'))
    assert.equal(second.reused, false)
    assert.deepEqual(await readFile(second.filePath), OTHER_ONE_PIXEL_PNG)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reuses an edited default PNG with the same pixel dimensions without touching it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modly-texture-reuse-'))
  const modelPath = join(dir, 'bunny.glb')
  const defaultPath = join(dir, 'bunny-texture-0.png')

  try {
    await writeFile(modelPath, Buffer.from('model'))
    await writeFile(defaultPath, OTHER_ONE_PIXEL_PNG)
    const before = await stat(defaultPath)

    const extracted = await extractModelTextureFile(modelPath, 0, ONE_PIXEL_PNG)
    const after = await stat(defaultPath)

    assert.equal(extracted.filePath, defaultPath)
    assert.equal(extracted.reused, true)
    assert.deepEqual(await readFile(defaultPath), OTHER_ONE_PIXEL_PNG)
    assert.equal(after.mtimeMs, before.mtimeMs)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('preserves a wrong-size or invalid default and creates a distinct fallback file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modly-texture-fallback-'))
  const damagedPng = Buffer.from(ONE_PIXEL_PNG)
  damagedPng[41] ^= 1

  try {
    for (const [caseName, occupiedData] of [
      ['wrong-size', pngHeaderWithSize(2, 1)],
      ['damaged', damagedPng],
      ['invalid', Buffer.from('artist work that is not a readable PNG')],
    ] as const) {
      const caseDir = join(dir, caseName)
      const modelPath = join(caseDir, 'bunny.glb')
      const defaultPath = join(caseDir, 'bunny-texture-0.png')
      await mkdir(caseDir)
      await writeFile(modelPath, Buffer.from('model'))
      await writeFile(defaultPath, occupiedData)

      const extracted = await extractModelTextureFile(modelPath, 0, ONE_PIXEL_PNG)

      assert.equal(extracted.filePath, join(caseDir, 'bunny-texture-0-1x1.png'))
      assert.equal(extracted.reused, false)
      assert.deepEqual(await readFile(defaultPath), occupiedData)
      assert.deepEqual(await readFile(extracted.filePath), ONE_PIXEL_PNG)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejects malformed extracted PNG data without creating a default file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modly-texture-invalid-'))
  const modelPath = join(dir, 'bunny.glb')
  const defaultPath = join(dir, 'bunny-texture-0.png')

  try {
    await writeFile(modelPath, Buffer.from('model'))
    await assert.rejects(
      extractModelTextureFile(modelPath, 0, Buffer.from('not a PNG')),
      /could not be prepared as a PNG/i,
    )
    await assert.rejects(readFile(defaultPath), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reports a malformed save, keeps watching, and recovers on the next valid save', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modly-texture-watch-'))
  const filePath = join(dir, 'paint.png')
  const updates: TextureWatchUpdate[] = []
  const service = new TextureWatchService()

  try {
    await writeFile(filePath, ONE_PIXEL_PNG)
    const initial = await service.start(7, filePath, (update) => updates.push(update))
    assert.equal(initial.state, 'ready')
    assert.equal(initial.width, 1)
    assert.equal(initial.height, 1)

    await writeFile(filePath, Buffer.from('not an image'))
    await waitFor(updates, (update) => update.state === 'reading')
    const failed = await waitFor(updates, (update) => update.state === 'error')
    assert.match(failed.message ?? '', /could not be read/)

    await writeFile(filePath, ONE_PIXEL_PNG)
    const recovered = await waitFor(
      updates,
      (update) => update.state === 'ready' && update.revision > failed.revision,
    )
    assert.equal(recovered.width, 1)
    assert.equal(recovered.height, 1)
    assert.match(recovered.dataUrl ?? '', /^data:image\/png;base64,/)
  } finally {
    service.stopAll()
    await rm(dir, { recursive: true, force: true })
  }
})
