import assert from 'node:assert/strict'
import test from 'node:test'

import type { TextureWatchUpdate } from '../../src/shared/types/liveTexture.ts'
import { createElectronApi } from './electron-api.ts'

test('preload exposes texture watching without exposing file system internals', async () => {
  const invokes: { channel: string; args: unknown[] }[] = []
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const api = createElectronApi({
    invoke: async (channel: string, ...args: unknown[]) => {
      invokes.push({ channel, args })
      if (channel === 'texture:watchModelTexture') {
        return { success: false, message: 'test response' }
      }
      return channel === 'texture:chooseAndWatch'
        ? { cancelled: true }
        : undefined
    },
    send: () => undefined,
    on: (channel, listener) => listeners.set(channel, listener),
    removeAllListeners: (channel) => listeners.delete(channel),
  }, { setZoomFactor: () => undefined })

  const modelRequest = {
    modelSource: '/workspace/Default/bunny.glb',
    textureIndex: 0,
    pngData: new Uint8Array([137, 80, 78, 71]),
  }
  assert.deepEqual(
    await api.texture.watchModelTexture(modelRequest),
    { success: false, message: 'test response' },
  )
  await api.texture.chooseAndWatch()
  await api.texture.stopWatching()
  assert.deepEqual(invokes, [
    { channel: 'texture:watchModelTexture', args: [modelRequest] },
    { channel: 'texture:chooseAndWatch', args: [] },
    { channel: 'texture:stopWatching', args: [] },
  ])

  let received: TextureWatchUpdate | null = null
  api.texture.onChange((update) => { received = update })
  listeners.get('texture:changed')?.({}, {
    state: 'reading',
    filePath: '/tmp/paint.png',
    fileName: 'paint.png',
    revision: 2,
    changedAt: 1,
  })
  assert.equal(received?.state, 'reading')

  api.texture.offChange()
  assert.equal(listeners.has('texture:changed'), false)
})
