import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'

import type {
  ModelTextureWatchResult,
  TextureWatchChoice,
  TextureWatchUpdate,
} from '@shared/types/liveTexture'
import {
  encodeLiveTexturePng,
  findLiveTextureTargets,
  prepareLiveTexture,
  replaceLiveTexture,
  type LiveTextureTarget,
} from './liveTexture'

type PanelState =
  | { kind: 'idle' }
  | { kind: 'preparing'; label: string; message: string }
  | { kind: 'reading'; fileName: string; filePath: string; message: string }
  | { kind: 'watching'; fileName: string; filePath: string; updatedAt: number }
  | { kind: 'error'; fileName?: string; message: string }

interface PendingChoice {
  mode: 'model' | 'different'
  targets: LiveTextureTarget[]
}

interface LiveTexturePanelProps {
  object: THREE.Object3D | null
  modelSource: string
  textureIndexes: ReadonlyMap<THREE.Texture, number>
  textureVisible: boolean
}

function timeLabel(value: number): string {
  return new Date(value).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  })
}

export default function LiveTexturePanel({
  object,
  modelSource,
  textureIndexes,
  textureVisible,
}: LiveTexturePanelProps): JSX.Element {
  const [watching, setWatching] = useState(false)
  const [panel, setPanel] = useState<PanelState>({ kind: 'idle' })
  const [pendingChoice, setPendingChoice] = useState<PendingChoice | null>(null)
  const latestRevision = useRef(0)
  const activeFilePath = useRef<string | null>(null)
  const activeTarget = useRef<LiveTextureTarget | null>(null)
  const liveTextures = useRef(new Map<string, THREE.Texture[]>())
  const foundTargets = useMemo(
    () => object ? findLiveTextureTargets(object, textureIndexes) : null,
    [object, textureIndexes],
  )

  const acceptUpdate = useCallback(async (update: TextureWatchUpdate): Promise<void> => {
    const target = activeTarget.current
    if (!target) return
    if (activeFilePath.current && update.filePath !== activeFilePath.current) return
    if (update.revision < latestRevision.current) return
    latestRevision.current = update.revision

    if (update.state === 'reading') {
      setPanel({
        kind: 'reading',
        fileName: update.fileName,
        filePath: update.filePath,
        message: update.message ?? 'Checking the saved texture…',
      })
      return
    }
    if (update.state === 'error') {
      setPanel({
        kind: 'error',
        fileName: update.fileName,
        message: update.message ?? 'The saved texture could not be read.',
      })
      return
    }

    if (update.width !== target.width || update.height !== target.height) {
      setPanel({
        kind: 'error',
        fileName: update.fileName,
        message: `This texture is ${update.width ?? '?'} × ${update.height ?? '?'}. The model uses ${target.width} × ${target.height}. Save it at ${target.width} × ${target.height} to update the preview.`,
      })
      return
    }
    if (!update.dataUrl) {
      setPanel({
        kind: 'error',
        fileName: update.fileName,
        message: 'The saved texture was empty and the preview was not updated.',
      })
      return
    }

    let texture: THREE.Texture
    try {
      texture = await new THREE.TextureLoader().loadAsync(update.dataUrl)
    } catch {
      if (update.revision !== latestRevision.current) return
      setPanel({
        kind: 'error',
        fileName: update.fileName,
        message: 'The saved texture could not be opened. It may still be saving or the file may be damaged.',
      })
      return
    }

    if (
      update.revision !== latestRevision.current
      || activeFilePath.current !== update.filePath
      || activeTarget.current !== target
    ) {
      texture.dispose()
      return
    }

    const replacements = target.bindings.map((binding, index) => {
      const replacement = index === 0 ? texture : texture.clone()
      prepareLiveTexture(replacement, binding.texture)
      replaceLiveTexture(binding, replacement)
      return replacement
    })
    const previous = liveTextures.current.get(target.id)
    liveTextures.current.set(target.id, replacements)
    previous?.forEach((previousTexture) => previousTexture.dispose())

    const appliedAt = Date.now()
    setPanel({
      kind: 'watching',
      fileName: update.fileName,
      filePath: update.filePath,
      updatedAt: appliedAt,
    })
    window.dispatchEvent(new CustomEvent('modly:texture-updated', {
      detail: {
        filePath: update.filePath,
        revision: update.revision,
        detectedAt: update.changedAt,
        savedAt: update.savedAt,
        appliedAt,
      },
    }))
  }, [])

  useEffect(() => {
    window.electron.texture.onChange(acceptUpdate)
    return () => window.electron.texture.offChange()
  }, [acceptUpdate])

  useEffect(() => () => {
    void window.electron.texture.stopWatching()
    for (const textures of liveTextures.current.values()) {
      textures.forEach((texture) => texture.dispose())
    }
    liveTextures.current.clear()
  }, [])

  const beginWatching = async (
    target: LiveTextureTarget,
    update: TextureWatchUpdate,
  ): Promise<void> => {
    activeTarget.current = target
    activeFilePath.current = update.filePath
    latestRevision.current = 0
    setWatching(true)
    setPendingChoice(null)
    await acceptUpdate(update)
  }

  const watchModelTarget = async (target: LiveTextureTarget): Promise<void> => {
    setPendingChoice(null)
    setPanel({
      kind: 'preparing',
      label: target.label,
      message: 'Preparing this model texture…',
    })

    let pngData: Uint8Array
    try {
      pngData = await encodeLiveTexturePng(target.texture)
    } catch {
      setPanel({
        kind: 'error',
        message: 'The model texture could not be prepared as a PNG. Try “Watch a different file…” instead.',
      })
      return
    }

    let result: ModelTextureWatchResult
    try {
      result = await window.electron.texture.watchModelTexture({
        modelSource,
        textureIndex: target.textureIndex,
        pngData,
      })
    } catch {
      setPanel({
        kind: 'error',
        message: 'The model texture could not be prepared. Try again or watch a different file.',
      })
      return
    }
    if (!result.success) {
      setPanel({ kind: 'error', message: result.message })
      return
    }
    await beginWatching(target, result.update)
  }

  const watchDifferentFileFor = async (target: LiveTextureTarget): Promise<void> => {
    let choice: TextureWatchChoice
    try {
      choice = await window.electron.texture.chooseAndWatch()
    } catch {
      setPanel({
        kind: 'error',
        message: 'The file could not be watched. Choose it again.',
      })
      return
    }
    if (choice.cancelled) return
    await beginWatching(target, choice.update)
  }

  const chooseTarget = (
    mode: PendingChoice['mode'],
    action: (target: LiveTextureTarget) => Promise<void>,
  ): void => {
    if (!foundTargets?.ok) {
      setPanel({
        kind: 'error',
        message: foundTargets?.message ?? 'The model is not ready for texture updates.',
      })
      return
    }
    if (foundTargets.targets.length === 1) {
      void action(foundTargets.defaultTarget)
      return
    }
    setPendingChoice({ mode, targets: foundTargets.targets })
  }

  const stopWatching = async (): Promise<void> => {
    await window.electron.texture.stopWatching()
    setWatching(false)
    setPanel({ kind: 'idle' })
    setPendingChoice(null)
    activeTarget.current = null
    activeFilePath.current = null
    latestRevision.current = 0
  }

  const choosePendingTarget = (target: LiveTextureTarget): void => {
    if (!pendingChoice) return
    if (pendingChoice.mode === 'model') {
      void watchModelTarget(target)
    } else {
      void watchDifferentFileFor(target)
    }
  }

  return (
    <div className="absolute top-4 left-1/2 -translate-x-1/2 z-20 flex max-w-[680px] flex-col overflow-hidden rounded-lg border border-zinc-700/60 bg-zinc-900/85 shadow-lg backdrop-blur-sm">
      <div className="flex items-stretch">
        <button
          type="button"
          data-testid="watch-texture-button"
          disabled={panel.kind === 'preparing'}
          onClick={() => {
            if (watching) {
              void stopWatching()
            } else {
              chooseTarget('model', watchModelTarget)
            }
          }}
          className={`px-3 py-2 text-xs transition-colors disabled:cursor-wait disabled:opacity-60 ${
            watching
              ? 'bg-violet-600 text-white hover:bg-violet-500'
              : 'text-zinc-200 hover:bg-zinc-700/70 hover:text-white'
          }`}
        >
          {watching ? 'Stop watching' : 'Watch model texture'}
        </button>

        {!watching && (
          <button
            type="button"
            data-testid="watch-different-texture-button"
            disabled={panel.kind === 'preparing'}
            onClick={() => chooseTarget('different', watchDifferentFileFor)}
            className="border-l border-zinc-700/60 px-3 py-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-700/70 hover:text-white disabled:cursor-wait disabled:opacity-60"
          >
            Watch a different file…
          </button>
        )}

        {panel.kind !== 'idle' && (
          <div
            data-testid="texture-watch-status"
            role={panel.kind === 'error' ? 'alert' : 'status'}
            className={`min-w-0 max-w-[460px] border-l px-3 py-1.5 ${
              panel.kind === 'error'
                ? 'border-red-500/50 bg-red-950/70'
                : 'border-zinc-700/60'
            }`}
          >
            <p className={`truncate text-xs font-medium ${
              panel.kind === 'error' ? 'text-red-200' : 'text-zinc-200'
            }`}>
              {panel.kind === 'error'
                ? 'Texture not updated'
                : panel.kind === 'preparing'
                  ? `Preparing ${panel.label}`
                  : panel.kind === 'reading'
                    ? `Checking ${panel.fileName}`
                    : `Watching ${panel.fileName}`}
            </p>
            {panel.kind === 'watching' ? (
              <p className="whitespace-normal break-all text-[10px] leading-tight text-zinc-400">
                Open {panel.filePath} in your paint app, edit it, then save.
                {!textureVisible && ' Choose Solid to see changes.'}
                {' '}Updated {timeLabel(panel.updatedAt)}.
              </p>
            ) : (
              <p className={`whitespace-normal text-[10px] leading-tight ${
                panel.kind === 'error' ? 'text-red-300' : 'text-zinc-500'
              }`}>
                {panel.message}
              </p>
            )}
          </div>
        )}
      </div>

      {pendingChoice && (
        <div
          data-testid="texture-target-choices"
          className="flex flex-wrap items-center gap-1 border-t border-zinc-700/60 px-2 py-1.5"
        >
          <span className="mr-1 text-[10px] text-zinc-500">
            {pendingChoice.mode === 'model'
              ? 'Choose a model texture'
              : 'Choose where to apply it'}
          </span>
          {pendingChoice.targets.map((target) => (
            <button
              key={target.id}
              type="button"
              onClick={() => choosePendingTarget(target)}
              className="rounded bg-zinc-800 px-2 py-1 text-[10px] text-zinc-200 hover:bg-zinc-700"
            >
              {target.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setPendingChoice(null)}
            className="rounded px-2 py-1 text-[10px] text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  )
}
