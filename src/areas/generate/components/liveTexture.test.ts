import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'

import {
  encodeLiveTexturePng,
  findLiveTextureTarget,
  findLiveTextureTargets,
  prepareLiveTexture,
  replaceLiveTexture,
} from './liveTexture.ts'
import {
  canDismissLiveTexturePanel,
  initialLiveTexturePanelView,
  reduceLiveTexturePanelView,
  shouldShowLiveTexturePill,
} from './liveTexturePanelState.ts'

function texture(width = 2, height = 2): THREE.DataTexture {
  return new THREE.DataTexture(new Uint8Array(width * height * 4), width, height)
}

test('finds one shared painted texture and replaces every material that uses it', () => {
  const original = texture()
  const first = new THREE.MeshBasicMaterial({ map: original })
  const second = new THREE.MeshBasicMaterial({ map: original })
  const group = new THREE.Group()
  group.add(
    new THREE.Mesh(new THREE.BoxGeometry(), first),
    new THREE.Mesh(new THREE.BoxGeometry(), second),
  )

  const found = findLiveTextureTarget(group)
  assert.equal(found.ok, true)
  if (!found.ok) return
  assert.equal(found.target.width, 2)
  assert.equal(found.target.height, 2)
  assert.equal(found.target.materials.length, 2)

  original.flipY = false
  original.wrapS = THREE.RepeatWrapping
  original.wrapT = THREE.MirroredRepeatWrapping
  const replacement = texture()
  prepareLiveTexture(replacement, original)
  replaceLiveTexture(found.target, replacement)

  assert.equal(first.map, replacement)
  assert.equal(second.map, replacement)
  assert.equal(replacement.flipY, false)
  assert.equal(replacement.wrapS, THREE.RepeatWrapping)
  assert.equal(replacement.wrapT, THREE.MirroredRepeatWrapping)
  assert.equal(replacement.magFilter, THREE.NearestFilter)
  assert.equal(replacement.minFilter, THREE.NearestFilter)
  assert.equal(replacement.generateMipmaps, false)
  assert.equal(replacement.colorSpace, THREE.SRGBColorSpace)
})

test('offers short model-only choices and keeps the first texture as the default', () => {
  const bodyTexture = texture()
  const secondTexture = texture()
  const bodyMaterial = new THREE.MeshBasicMaterial({ map: bodyTexture })
  const secondMaterial = new THREE.MeshBasicMaterial({ map: secondTexture })
  bodyMaterial.name = 'Body'
  secondMaterial.name = 'Material.001'
  const group = new THREE.Group()
  group.add(
    new THREE.Mesh(new THREE.BoxGeometry(), secondMaterial),
    new THREE.Mesh(new THREE.BoxGeometry(), bodyMaterial),
  )
  const indexes = new Map<THREE.Texture, number>([
    [bodyTexture, 0],
    [secondTexture, 2],
  ])

  const found = findLiveTextureTargets(group, indexes)
  assert.equal(found.ok, true)
  if (!found.ok) return
  assert.deepEqual(
    found.targets.map((target) => ({
      label: target.label,
      textureIndex: target.textureIndex,
    })),
    [
      { label: 'Body colours', textureIndex: 0 },
      { label: 'Second material', textureIndex: 2 },
    ],
  )
  assert.equal(found.defaultTarget, found.targets[0])

  const replacement = texture()
  const secondTarget = found.targets[1]
  prepareLiveTexture(replacement, secondTarget.texture)
  replaceLiveTexture(secondTarget.bindings[0], replacement)
  assert.equal(bodyMaterial.map, bodyTexture)
  assert.equal(secondMaterial.map, replacement)
})

test('groups transformed texture clones by their glTF texture index', () => {
  const firstTexture = texture()
  const transformedClone = texture()
  firstTexture.offset.set(0.1, 0.2)
  transformedClone.offset.set(0.5, 0.75)
  const firstMaterial = new THREE.MeshBasicMaterial({ map: firstTexture })
  const secondMaterial = new THREE.MeshBasicMaterial({ map: transformedClone })
  const group = new THREE.Group()
  group.add(
    new THREE.Mesh(new THREE.BoxGeometry(), firstMaterial),
    new THREE.Mesh(new THREE.BoxGeometry(), secondMaterial),
  )

  const found = findLiveTextureTargets(group, new Map([
    [firstTexture, 3],
    [transformedClone, 3],
  ]))
  assert.equal(found.ok, true)
  if (!found.ok) return
  assert.equal(found.targets.length, 1)
  assert.equal(found.defaultTarget.bindings.length, 2)

  const replacements = found.defaultTarget.bindings.map((binding) => {
    const replacement = texture()
    prepareLiveTexture(replacement, binding.texture)
    replaceLiveTexture(binding, replacement)
    return replacement
  })
  assert.deepEqual(replacements[0].offset.toArray(), [0.1, 0.2])
  assert.deepEqual(replacements[1].offset.toArray(), [0.5, 0.75])
})

test('keeps duplicate and generic material names distinguishable', () => {
  const group = new THREE.Group()
  const indexes = new Map<THREE.Texture, number>()
  for (let index = 0; index < 3; index += 1) {
    const map = texture()
    indexes.set(map, index)
    const material = new THREE.MeshBasicMaterial({ map })
    material.name = index === 0
      ? 'Body colours'
      : index === 1
        ? 'Body'
        : 'Material_0.002'
    group.add(new THREE.Mesh(new THREE.BoxGeometry(), material))
  }

  const found = findLiveTextureTargets(group, indexes)
  assert.equal(found.ok, true)
  if (!found.ok) return
  assert.deepEqual(
    found.targets.map((target) => target.label),
    ['Body colours', 'Second material', 'Third material'],
  )
  assert.equal(new Set(found.targets.map((target) => target.label)).size, 3)
})

test('the single-target helper still asks for a choice when several textures exist', () => {
  const group = new THREE.Group()
  group.add(
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: texture() })),
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: texture() })),
  )

  const found = findLiveTextureTarget(group)
  assert.equal(found.ok, false)
  if (found.ok) return
  assert.match(found.message, /Choose which model texture/)
})

test('encodes the already-loaded model image through a PNG canvas', async () => {
  const image = { width: 4, height: 3 }
  const source = new THREE.Texture(image as unknown as TexImageSource)
  const pngBytes = new Uint8Array([137, 80, 78, 71])
  let drawnImage: unknown = null
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: (drawn: unknown) => { drawnImage = drawn },
    }),
    toBlob: (callback: BlobCallback) => {
      callback(new Blob([pngBytes], { type: 'image/png' }))
    },
  } as unknown as HTMLCanvasElement

  const encoded = await encodeLiveTexturePng(source, () => canvas)
  assert.equal(canvas.width, 4)
  assert.equal(canvas.height, 3)
  assert.equal(drawnImage, image)
  assert.deepEqual(encoded, pngBytes)
})

test('starts a live texture watch collapsed and opens only when asked', () => {
  let view = reduceLiveTexturePanelView(
    initialLiveTexturePanelView,
    { type: 'watch-started' },
  )
  assert.equal(view.mode, 'collapsed')

  view = reduceLiveTexturePanelView(view, { type: 'expand' })
  assert.equal(view.mode, 'expanded')

  view = reduceLiveTexturePanelView(view, { type: 'dismiss' })
  assert.equal(view.mode, 'collapsed')
})

test('keeps a texture problem expanded until dismissal or a good save', () => {
  let view = reduceLiveTexturePanelView(
    initialLiveTexturePanelView,
    { type: 'watch-started' },
  )
  view = reduceLiveTexturePanelView(view, {
    type: 'problem',
    problemKey: 'paint.png:4',
  })
  assert.equal(view.mode, 'error')

  view = reduceLiveTexturePanelView(view, { type: 'progress' })
  assert.equal(view.mode, 'error')

  view = reduceLiveTexturePanelView(view, { type: 'save-succeeded' })
  assert.deepEqual(view, { mode: 'collapsed', problemKey: null })
})

test('does not reopen a dismissed retry, but a new problem still takes priority', () => {
  let view = reduceLiveTexturePanelView(
    { mode: 'collapsed', problemKey: null },
    { type: 'problem', problemKey: 'paint.png:7' },
  )
  view = reduceLiveTexturePanelView(view, { type: 'dismiss' })
  assert.equal(view.mode, 'collapsed')

  view = reduceLiveTexturePanelView(view, {
    type: 'problem',
    problemKey: 'paint.png:7',
  })
  assert.equal(view.mode, 'collapsed')

  view = reduceLiveTexturePanelView(view, {
    type: 'problem',
    problemKey: 'paint.png:8',
  })
  assert.equal(view.mode, 'error')
})

test('keeps deliberate details open through healthy saves and resets after stop', () => {
  let view = reduceLiveTexturePanelView(
    { mode: 'collapsed', problemKey: null },
    { type: 'expand' },
  )
  view = reduceLiveTexturePanelView(view, { type: 'save-succeeded' })
  assert.equal(view.mode, 'expanded')

  view = reduceLiveTexturePanelView(view, { type: 'stopped' })
  assert.deepEqual(view, initialLiveTexturePanelView)
})

test('lets a model-not-ready problem collapse before watching has started', () => {
  let view = reduceLiveTexturePanelView(
    initialLiveTexturePanelView,
    { type: 'problem', problemKey: 'model-not-ready' },
  )
  assert.equal(canDismissLiveTexturePanel(view, false, true), true)

  view = reduceLiveTexturePanelView(view, { type: 'dismiss' })
  assert.equal(shouldShowLiveTexturePill(view, false, true), true)
  assert.equal(canDismissLiveTexturePanel(view, false, true), false)
})
