import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'

import {
  applyViewerRenderSize,
  calculateInGameRenderSize,
  chooseViewerRenderSize,
  type ViewerComposer,
  type ViewerRenderer,
} from './viewerPresentation.ts'

test('matches the 960x540 game reference at a 1920x1080 canvas', () => {
  assert.deepEqual(calculateInGameRenderSize(1920, 1080), { width: 960, height: 540 })
})

test('keeps the viewer aspect ratio while rendering at half size or below the game cap', () => {
  assert.deepEqual(calculateInGameRenderSize(1200, 800), { width: 600, height: 400 })
  assert.deepEqual(calculateInGameRenderSize(2560, 1440), { width: 960, height: 540 })
  assert.deepEqual(calculateInGameRenderSize(1600, 1200), { width: 720, height: 540 })
})

test('uses the native canvas size when the game view is off or a capture is pending', () => {
  assert.deepEqual(chooseViewerRenderSize(1920, 1080, false, false), { width: 1920, height: 1080 })
  assert.deepEqual(chooseViewerRenderSize(1920, 1080, true, true), { width: 1920, height: 1080 })
  assert.deepEqual(chooseViewerRenderSize(1920, 1080, true, false), { width: 960, height: 540 })
})

test('rejects invalid sizes instead of silently producing a partial frame', () => {
  assert.throws(() => calculateInGameRenderSize(0, 1080), /must be positive/)
  assert.throws(() => chooseViewerRenderSize(1920, Number.NaN, true, false), /must be positive/)
})

test('sizes the composer in real pixels, restores the canvas, and uses soft filtering', () => {
  const rendererCalls: Array<[number, number, boolean | undefined]> = []
  const composerCalls: Array<[number, number, boolean | undefined]> = []
  const renderer: ViewerRenderer = {
    getPixelRatio: () => 2,
    setSize: (width, height, updateStyle) => {
      rendererCalls.push([width, height, updateStyle])
    },
  }
  const makeBuffer = () => ({
    width: 2000,
    height: 1200,
    texture: {
      minFilter: THREE.NearestFilter as THREE.MinificationTextureFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: true,
      needsUpdate: false,
    },
  })
  const inputBuffer = makeBuffer()
  const outputBuffer = makeBuffer()
  const composer: ViewerComposer = {
    inputBuffer,
    outputBuffer,
    setSize: (width, height, updateStyle) => {
      composerCalls.push([width, height, updateStyle])
      inputBuffer.width = outputBuffer.width = Math.round(width * 2)
      inputBuffer.height = outputBuffer.height = Math.round(height * 2)
    },
    render: () => {},
  }

  applyViewerRenderSize(composer, renderer, 1000, 600, 960, 540)

  assert.deepEqual(composerCalls, [[480, 270, false]])
  assert.deepEqual(rendererCalls, [[1000, 600, false]])
  assert.equal(inputBuffer.width, 960)
  assert.equal(inputBuffer.height, 540)
  assert.equal(inputBuffer.texture.minFilter, THREE.LinearFilter)
  assert.equal(inputBuffer.texture.magFilter, THREE.LinearFilter)
  assert.equal(inputBuffer.texture.generateMipmaps, false)
  assert.equal(inputBuffer.texture.needsUpdate, true)
  assert.equal(outputBuffer.texture.minFilter, THREE.LinearFilter)

  applyViewerRenderSize(composer, renderer, 1000, 600, 960, 540)
  assert.equal(composerCalls.length, 1)
  assert.equal(rendererCalls.length, 1)
})
