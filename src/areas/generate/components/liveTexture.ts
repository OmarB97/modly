import * as THREE from 'three'

type PaintedMaterial = THREE.Material & { map: THREE.Texture | null }

export interface LiveTextureBinding {
  texture: THREE.Texture
  materials: PaintedMaterial[]
}

export interface LiveTextureTarget {
  id: string
  label: string
  textureIndex: number
  texture: THREE.Texture
  materials: PaintedMaterial[]
  bindings: LiveTextureBinding[]
  width: number
  height: number
}

export type LiveTextureTargetResult =
  | { ok: true; target: LiveTextureTarget }
  | { ok: false; message: string }

export type LiveTextureTargetsResult =
  | { ok: true; targets: LiveTextureTarget[]; defaultTarget: LiveTextureTarget }
  | { ok: false; message: string }

interface TargetGroup {
  id: string
  sourceIndex?: number
  firstSeen: number
  bindings: Map<THREE.Texture, Set<PaintedMaterial>>
  materialNames: Set<string>
}

function materialList(value: THREE.Material | THREE.Material[]): THREE.Material[] {
  return Array.isArray(value) ? value : [value]
}

function hasPaintedTexture(material: THREE.Material): material is PaintedMaterial {
  return 'map' in material && material.map instanceof THREE.Texture
}

function textureSize(texture: THREE.Texture): { width: number; height: number } | null {
  const image = texture.image as { width?: unknown; height?: unknown } | undefined
  const width = Math.trunc(Number(image?.width))
  const height = Math.trunc(Number(image?.height))
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : null
}

function shortMaterialName(names: Set<string>): string | null {
  for (const name of names) {
    let words = name
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[._-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    words = words
      .replace(/^(material|mat|texture|image)( \d+)*\s+/i, '')
      .replace(/\s+(material|mat)( \d+)*$/i, '')
      .replace(/\s+(texture|image|diffuse|albedo|base colou?rs?|colou?rs?)$/i, '')
      .trim()
    if (
      !words
      || words.length > 18
      || /^\d+( \d+)*$/.test(words)
      || /^(material|mat|default|texture|image|base colou?rs?)( \d+)*$/i.test(words)
    ) {
      continue
    }
    return words.charAt(0).toUpperCase() + words.slice(1)
  }
  return null
}

function fallbackLabel(index: number): string {
  const ordinals = ['Main colours', 'Second material', 'Third material', 'Fourth material', 'Fifth material']
  return ordinals[index] ?? `Material ${index + 1}`
}

function uniqueTargetLabel(preferred: string | null, index: number, used: Set<string>): string {
  const choices = [preferred ? `${preferred} colours` : null, fallbackLabel(index), `Material ${index + 1}`]
  for (const choice of choices) {
    if (!choice || used.has(choice.toLowerCase())) continue
    used.add(choice.toLowerCase())
    return choice
  }
  let suffix = index + 1
  while (used.has(`material ${suffix}`)) suffix += 1
  const choice = `Material ${suffix}`
  used.add(choice.toLowerCase())
  return choice
}

export function findLiveTextureTargets(
  object: THREE.Object3D,
  textureIndexes: ReadonlyMap<THREE.Texture, number> = new Map(),
): LiveTextureTargetsResult {
  const groups = new Map<string, TargetGroup>()
  let firstSeen = 0

  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return
    const original = child.userData.originalMaterial as THREE.Material | THREE.Material[] | undefined
    const source = original ?? child.material
    for (const material of materialList(source)) {
      if (!hasPaintedTexture(material) || !material.map) continue
      const texture = material.map
      const sourceIndex = textureIndexes.get(texture)
      const id = sourceIndex === undefined ? `texture:${texture.uuid}` : `gltf:${sourceIndex}`
      let group = groups.get(id)
      if (!group) {
        group = {
          id,
          sourceIndex,
          firstSeen: firstSeen++,
          bindings: new Map(),
          materialNames: new Set(),
        }
        groups.set(id, group)
      }
      const materials = group.bindings.get(texture) ?? new Set<PaintedMaterial>()
      materials.add(material)
      group.bindings.set(texture, materials)
      if (material.name) group.materialNames.add(material.name)
    }
  })

  if (groups.size === 0) {
    return { ok: false, message: 'This model has no painted texture to update.' }
  }

  const sortedGroups = [...groups.values()].sort((left, right) => {
    if (left.sourceIndex !== undefined && right.sourceIndex !== undefined) {
      return left.sourceIndex - right.sourceIndex
    }
    if (left.sourceIndex !== undefined) return -1
    if (right.sourceIndex !== undefined) return 1
    return left.firstSeen - right.firstSeen
  })

  const usedLabels = new Set<string>()
  const targets: LiveTextureTarget[] = []
  for (const [targetIndex, group] of sortedGroups.entries()) {
    const bindings: LiveTextureBinding[] = []
    let expectedSize: { width: number; height: number } | null = null
    for (const [texture, materials] of group.bindings) {
      const size = textureSize(texture)
      if (!size) return { ok: false, message: 'The model texture size could not be read.' }
      if (expectedSize && (size.width !== expectedSize.width || size.height !== expectedSize.height)) {
        return { ok: false, message: 'One model texture has sizes that do not match.' }
      }
      expectedSize = size
      bindings.push({ texture, materials: [...materials] })
    }
    if (!expectedSize || !bindings[0]) {
      return { ok: false, message: 'The model texture could not be read.' }
    }
    targets.push({
      id: group.id,
      label: uniqueTargetLabel(shortMaterialName(group.materialNames), targetIndex, usedLabels),
      textureIndex: group.sourceIndex ?? targetIndex,
      texture: bindings[0].texture,
      materials: bindings.flatMap((binding) => binding.materials),
      bindings,
      ...expectedSize,
    })
  }

  return {
    ok: true,
    targets,
    defaultTarget: targets[0],
  }
}

export function findLiveTextureTarget(object: THREE.Object3D): LiveTextureTargetResult {
  const found = findLiveTextureTargets(object)
  if (!found.ok) return found
  if (found.targets.length > 1) {
    return {
      ok: false,
      message: 'Choose which model texture to update.',
    }
  }
  return { ok: true, target: found.defaultTarget }
}

export async function encodeLiveTexturePng(
  texture: THREE.Texture,
  createCanvas: () => HTMLCanvasElement = () => document.createElement('canvas'),
): Promise<Uint8Array> {
  const size = textureSize(texture)
  if (!size) throw new Error('The model texture size could not be read.')
  const image = texture.image as CanvasImageSource & {
    data?: ArrayBufferView
    width: number
    height: number
  }
  if (!image) throw new Error('The model texture could not be read.')

  const canvas = createCanvas()
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The model texture could not be prepared as a PNG.')

  if (image.data && image.data.byteLength === size.width * size.height * 4) {
    const pixels = new Uint8ClampedArray(
      image.data.buffer,
      image.data.byteOffset,
      image.data.byteLength,
    )
    const imageData = context.createImageData(size.width, size.height)
    imageData.data.set(pixels)
    context.putImageData(imageData, 0, 0)
  } else {
    context.drawImage(image, 0, 0, size.width, size.height)
  }

  const blob = await new Promise<Blob | null>((resolveBlob) => {
    canvas.toBlob(resolveBlob, 'image/png')
  })
  if (!blob) throw new Error('The model texture could not be prepared as a PNG.')
  return new Uint8Array(await blob.arrayBuffer())
}

export function prepareLiveTexture(texture: THREE.Texture, source: THREE.Texture): void {
  texture.name = source.name
  texture.userData = { ...source.userData }
  texture.wrapS = source.wrapS
  texture.wrapT = source.wrapT
  texture.flipY = source.flipY
  texture.channel = source.channel
  texture.offset.copy(source.offset)
  texture.repeat.copy(source.repeat)
  texture.center.copy(source.center)
  texture.rotation = source.rotation
  texture.matrixAutoUpdate = source.matrixAutoUpdate
  texture.matrix.copy(source.matrix)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  texture.needsUpdate = true
}

export function replaceLiveTexture(
  target: Pick<LiveTextureTarget, 'materials'>,
  texture: THREE.Texture,
): void {
  for (const material of target.materials) {
    material.map = texture
    material.needsUpdate = true
  }
}
