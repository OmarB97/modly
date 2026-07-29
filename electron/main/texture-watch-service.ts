import { watch as watchDirectory, type FSWatcher } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'

import type { TextureWatchUpdate } from '../../src/shared/types/liveTexture'
import { resolvePathWithinRoot } from './extension-path-guard'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const SAVE_SETTLE_MS = 60
const RETRY_MS = 120
const MAX_READ_ATTEMPTS = 6
const CRC_TABLE = new Uint32Array(256)

for (let index = 0; index < CRC_TABLE.length; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  }
  CRC_TABLE[index] = value >>> 0
}

interface WatchedTexture {
  ownerId: number
  filePath: string
  fileName: string
  revision: number
  watcher: FSWatcher
  timer: ReturnType<typeof setTimeout> | null
  send: (update: TextureWatchUpdate) => void
}

export interface PngInfo {
  width: number
  height: number
}

export interface ExtractedModelTexture extends PngInfo {
  filePath: string
  fileName: string
  reused: boolean
}

function chunkCrc(buffer: Buffer, start: number, end: number): number {
  let crc = 0xffffffff
  for (let index = start; index < end; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function readPngInfo(buffer: Buffer): PngInfo {
  if (
    buffer.length < PNG_SIGNATURE.length + 12
    || !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new Error('invalid PNG header')
  }

  let offset = PNG_SIGNATURE.length
  let width = 0
  let height = 0
  let sawHeader = false
  let sawImageData = false
  let sawEnd = false

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) throw new Error('incomplete PNG file')
    const length = buffer.readUInt32BE(offset)
    const typeStart = offset + 4
    const dataStart = typeStart + 4
    const dataEnd = dataStart + length
    const nextOffset = dataEnd + 4
    if (dataEnd < dataStart || nextOffset > buffer.length) {
      throw new Error('incomplete PNG file')
    }

    const expectedCrc = buffer.readUInt32BE(dataEnd)
    if (chunkCrc(buffer, typeStart, dataEnd) !== expectedCrc) {
      throw new Error('damaged PNG file')
    }

    const chunkType = buffer.toString('ascii', typeStart, dataStart)
    if (chunkType === 'IHDR') {
      if (sawHeader || offset !== PNG_SIGNATURE.length || length !== 13) {
        throw new Error('invalid PNG header')
      }
      width = buffer.readUInt32BE(dataStart)
      height = buffer.readUInt32BE(dataStart + 4)
      sawHeader = true
    } else if (chunkType === 'IDAT') {
      sawImageData = true
    } else if (chunkType === 'IEND') {
      if (length !== 0 || nextOffset !== buffer.length) {
        throw new Error('incomplete PNG file')
      }
      sawEnd = true
    }

    offset = nextOffset
    if (sawEnd) break
  }

  if (!sawHeader || !sawImageData || !sawEnd || width < 1 || height < 1) {
    throw new Error('incomplete PNG file')
  }

  return { width, height }
}

export function resolvePreviewModelPath(workspaceDir: string, modelSource: string): string {
  if (modelSource.startsWith('/workspace/')) {
    let workspacePath: string
    try {
      workspacePath = decodeURIComponent(modelSource.slice('/workspace/'.length))
    } catch {
      throw new Error('This model path could not be read. Use “Watch a different file…” instead.')
    }
    try {
      return resolvePathWithinRoot(workspaceDir, workspacePath)
    } catch {
      throw new Error('This model path could not be read. Use “Watch a different file…” instead.')
    }
  }

  if (modelSource.startsWith('/optimize/serve-file?')) {
    const query = new URLSearchParams(modelSource.slice(modelSource.indexOf('?') + 1))
    const servedPath = query.get('path')
    if (!servedPath) {
      throw new Error('This model path could not be read. Use “Watch a different file…” instead.')
    }
    if (isAbsolute(servedPath)) return resolve(servedPath)
    try {
      return resolvePathWithinRoot(workspaceDir, servedPath)
    } catch {
      throw new Error('This model path could not be read. Use “Watch a different file…” instead.')
    }
  }

  throw new Error('This model file could not be found. Use “Watch a different file…” instead.')
}

function fileErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

async function existingPngMatches(filePath: string, expected: PngInfo): Promise<'missing' | 'matching' | 'occupied'> {
  try {
    const info = readPngInfo(await readFile(filePath))
    return info.width === expected.width && info.height === expected.height
      ? 'matching'
      : 'occupied'
  } catch (error) {
    return fileErrorCode(error) === 'ENOENT' ? 'missing' : 'occupied'
  }
}

export async function extractModelTextureFile(
  modelFilePath: string,
  textureIndex: number,
  pngData: Buffer,
): Promise<ExtractedModelTexture> {
  if (!Number.isSafeInteger(textureIndex) || textureIndex < 0) {
    throw new Error('The model texture choice was not valid. Choose it again.')
  }

  const modelExtension = extname(modelFilePath).toLowerCase()
  if (modelExtension !== '.glb' && modelExtension !== '.gltf') {
    throw new Error('This model does not have a texture Modly can prepare. Use “Watch a different file…” instead.')
  }

  try {
    const modelStat = await stat(modelFilePath)
    if (!modelStat.isFile()) throw new Error('not a file')
  } catch {
    throw new Error('The model file could not be found. Use “Watch a different file…” instead.')
  }

  let expected: PngInfo
  try {
    expected = readPngInfo(pngData)
  } catch {
    throw new Error('The model texture could not be prepared as a PNG. Try again or watch a different file.')
  }

  const modelStem = basename(modelFilePath, modelExtension)
  const defaultStem = `${modelStem}-texture-${textureIndex}`
  const defaultPath = resolve(dirname(modelFilePath), `${defaultStem}.png`)
  const sizedStem = `${defaultStem}-${expected.width}x${expected.height}`

  for (let suffix = 0; suffix < 1_000; suffix += 1) {
    const filePath = suffix === 0
      ? defaultPath
      : resolve(dirname(modelFilePath), `${sizedStem}${suffix === 1 ? '' : `-${suffix}`}.png`)
    const state = await existingPngMatches(filePath, expected)
    if (state === 'matching') {
      return {
        filePath,
        fileName: basename(filePath),
        ...expected,
        reused: true,
      }
    }
    if (state === 'occupied') continue

    try {
      await writeFile(filePath, pngData, { flag: 'wx' })
      return {
        filePath,
        fileName: basename(filePath),
        ...expected,
        reused: false,
      }
    } catch (error) {
      if (fileErrorCode(error) === 'EEXIST') continue
      throw new Error(`The model texture could not be saved beside ${basename(modelFilePath)}.`)
    }
  }

  throw new Error(`The model texture could not be saved beside ${basename(modelFilePath)}.`)
}

export class TextureWatchService {
  private sessions = new Map<number, WatchedTexture>()

  async start(
    ownerId: number,
    filePath: string,
    send: (update: TextureWatchUpdate) => void,
  ): Promise<TextureWatchUpdate> {
    if (extname(filePath).toLowerCase() !== '.png') {
      throw new Error('Live texture updates currently support PNG files.')
    }

    this.stop(ownerId)

    const fileName = basename(filePath)
    const session: WatchedTexture = {
      ownerId,
      filePath,
      fileName,
      revision: 0,
      watcher: watchDirectory(dirname(filePath), (_eventType, changedName) => {
        if (changedName && changedName.toString() !== fileName) return
        this.queueRead(session)
      }),
      timer: null,
      send,
    }
    session.watcher.on('error', () => {
      if (this.sessions.get(ownerId) !== session) return
      const revision = ++session.revision
      send({
        state: 'error',
        filePath,
        fileName,
        revision,
        changedAt: Date.now(),
        message: 'Texture watching stopped because the file could not be watched. Choose it again to retry.',
      })
      this.stop(ownerId)
    })
    this.sessions.set(ownerId, session)

    const revision = ++session.revision
    return this.readUpdate(session, revision)
  }

  stop(ownerId: number): void {
    const session = this.sessions.get(ownerId)
    if (!session) return
    this.sessions.delete(ownerId)
    if (session.timer) clearTimeout(session.timer)
    session.watcher.close()
  }

  stopAll(): void {
    for (const ownerId of [...this.sessions.keys()]) this.stop(ownerId)
  }

  private queueRead(session: WatchedTexture): void {
    if (this.sessions.get(session.ownerId) !== session) return
    const revision = ++session.revision
    if (session.timer) clearTimeout(session.timer)
    session.send({
      state: 'reading',
      filePath: session.filePath,
      fileName: session.fileName,
      revision,
      changedAt: Date.now(),
      message: 'Checking the saved texture…',
    })
    session.timer = setTimeout(() => {
      session.timer = null
      void this.publishAfterSave(session, revision, 0)
    }, SAVE_SETTLE_MS)
  }

  private async publishAfterSave(
    session: WatchedTexture,
    revision: number,
    attempt: number,
  ): Promise<void> {
    if (this.sessions.get(session.ownerId) !== session || session.revision !== revision) return

    const update = await this.readUpdate(session, revision)
    if (this.sessions.get(session.ownerId) !== session || session.revision !== revision) return
    session.send(update)

    if (update.state === 'error' && attempt + 1 < MAX_READ_ATTEMPTS) {
      session.timer = setTimeout(() => {
        session.timer = null
        void this.publishAfterSave(session, revision, attempt + 1)
      }, RETRY_MS)
    }
  }

  private async readUpdate(session: WatchedTexture, revision: number): Promise<TextureWatchUpdate> {
    const changedAt = Date.now()
    try {
      const [buffer, fileStat] = await Promise.all([
        readFile(session.filePath),
        stat(session.filePath),
      ])
      const { width, height } = readPngInfo(buffer)
      return {
        state: 'ready',
        filePath: session.filePath,
        fileName: session.fileName,
        revision,
        changedAt,
        savedAt: fileStat.mtimeMs,
        width,
        height,
        dataUrl: `data:image/png;base64,${buffer.toString('base64')}`,
      }
    } catch {
      return {
        state: 'error',
        filePath: session.filePath,
        fileName: session.fileName,
        revision,
        changedAt,
        message: 'The saved texture could not be read. It may still be saving or the file may be damaged.',
      }
    }
  }
}
