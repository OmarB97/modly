import * as THREE from 'three'

export const IN_GAME_MAX_WIDTH = 960
export const IN_GAME_MAX_HEIGHT = 540

export interface ViewerRenderSize {
  width: number
  height: number
}

interface ComposerBuffer {
  width: number
  height: number
  texture: {
    minFilter: THREE.MinificationTextureFilter
    magFilter: THREE.MagnificationTextureFilter
    generateMipmaps: boolean
    needsUpdate: boolean
  }
}

export interface ViewerComposer {
  inputBuffer: ComposerBuffer
  outputBuffer: ComposerBuffer
  setSize: (width: number, height: number, updateStyle?: boolean) => void
  render: (deltaTime?: number) => void
}

export interface ViewerRenderer {
  getPixelRatio: () => number
  setSize: (width: number, height: number, updateStyle?: boolean) => void
}

function requirePositiveSize(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`Viewer render size must be positive, received ${width}x${height}.`)
  }
}

/**
 * Render at half the real canvas size while retaining the viewer's aspect ratio.
 * The cap makes a 1920x1080 canvas land exactly on the operator kit's 960x540
 * soft buffer and avoids rendering above the game's reference resolution.
 */
export function calculateInGameRenderSize(fullWidth: number, fullHeight: number): ViewerRenderSize {
  requirePositiveSize(fullWidth, fullHeight)
  const scale = Math.min(
    0.5,
    IN_GAME_MAX_WIDTH / fullWidth,
    IN_GAME_MAX_HEIGHT / fullHeight,
  )
  return {
    width: Math.max(1, Math.round(fullWidth * scale)),
    height: Math.max(1, Math.round(fullHeight * scale)),
  }
}

export function chooseViewerRenderSize(
  fullWidth: number,
  fullHeight: number,
  viewAsInGame: boolean,
  capturing: boolean,
): ViewerRenderSize {
  requirePositiveSize(fullWidth, fullHeight)
  return viewAsInGame && !capturing
    ? calculateInGameRenderSize(fullWidth, fullHeight)
    : { width: Math.round(fullWidth), height: Math.round(fullHeight) }
}

function keepComposerUpscaleSoft(composer: ViewerComposer): void {
  for (const { texture } of [composer.inputBuffer, composer.outputBuffer]) {
    const changed = texture.minFilter !== THREE.LinearFilter
      || texture.magFilter !== THREE.LinearFilter
      || texture.generateMipmaps
    texture.minFilter = THREE.LinearFilter
    texture.magFilter = THREE.LinearFilter
    texture.generateMipmaps = false
    if (changed) texture.needsUpdate = true
  }
}

/**
 * EffectComposer.setSize also sizes its outline and depth work correctly, but
 * it temporarily sizes the renderer too. Restore the R3F canvas immediately;
 * the composer stays at targetWidth x targetHeight and its final pass then
 * enlarges that image into the full canvas.
 */
export function applyViewerRenderSize(
  composer: ViewerComposer,
  renderer: ViewerRenderer,
  viewportWidth: number,
  viewportHeight: number,
  targetWidth: number,
  targetHeight: number,
): void {
  requirePositiveSize(viewportWidth, viewportHeight)
  requirePositiveSize(targetWidth, targetHeight)
  keepComposerUpscaleSoft(composer)

  const width = Math.max(1, Math.round(targetWidth))
  const height = Math.max(1, Math.round(targetHeight))
  if (
    composer.inputBuffer.width === width
    && composer.inputBuffer.height === height
    && composer.outputBuffer.width === width
    && composer.outputBuffer.height === height
  ) {
    return
  }

  const pixelRatio = renderer.getPixelRatio()
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
    throw new Error(`Viewer pixel ratio must be positive, received ${pixelRatio}.`)
  }

  try {
    composer.setSize(width / pixelRatio, height / pixelRatio, false)
  } finally {
    renderer.setSize(viewportWidth, viewportHeight, false)
  }
}
