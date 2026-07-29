import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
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
import {
  canDismissLiveTexturePanel,
  initialLiveTexturePanelView,
  reduceLiveTexturePanelView,
  shouldShowLiveTexturePill,
} from './liveTexturePanelState'

type PanelState =
  | { kind: 'idle' }
  | { kind: 'preparing'; label: string; message: string }
  | { kind: 'reading'; fileName: string; filePath: string; message: string }
  | { kind: 'watching'; fileName: string; filePath: string; updatedAt: number }
  | { kind: 'error'; fileName?: string; filePath?: string; message: string }

type ErrorPanelState = Extract<PanelState, { kind: 'error' }>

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

function updateProblemKey(update: TextureWatchUpdate): string {
  return `${update.filePath}:${update.revision}`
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
  const [view, dispatchView] = useReducer(
    reduceLiveTexturePanelView,
    initialLiveTexturePanelView,
  )
  const [reloadPulse, setReloadPulse] = useState<number | null>(null)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLButtonElement>(null)
  const detailsRef = useRef<HTMLElement>(null)
  const actionProblemSequence = useRef(0)
  const latestRevision = useRef(0)
  const activeFilePath = useRef<string | null>(null)
  const activeTarget = useRef<LiveTextureTarget | null>(null)
  const liveTextures = useRef(new Map<string, THREE.Texture[]>())
  const foundTargets = useMemo(
    () => object ? findLiveTextureTargets(object, textureIndexes) : null,
    [object, textureIndexes],
  )

  const showProblem = useCallback((
    problem: ErrorPanelState,
    problemKey?: string,
  ): void => {
    setPanel(problem)
    const key = problemKey ?? `action:${++actionProblemSequence.current}`
    dispatchView({ type: 'problem', problemKey: key })
  }, [])

  const expandDetails = useCallback((): void => {
    dispatchView({ type: 'expand' })
    window.requestAnimationFrame(() => detailsRef.current?.focus())
  }, [])

  const dismissDetails = useCallback((restorePillFocus = false): void => {
    dispatchView({ type: 'dismiss' })
    if (restorePillFocus) {
      window.requestAnimationFrame(() => pillRef.current?.focus())
    }
  }, [])

  const acceptUpdate = useCallback(async (update: TextureWatchUpdate): Promise<void> => {
    const target = activeTarget.current
    if (!target) return
    if (activeFilePath.current && update.filePath !== activeFilePath.current) return
    if (update.revision < latestRevision.current) return
    latestRevision.current = update.revision

    if (update.state === 'reading') {
      setPanel((current) => current.kind === 'error' ? current : {
        kind: 'reading',
        fileName: update.fileName,
        filePath: update.filePath,
        message: update.message ?? 'Checking the saved texture…',
      })
      dispatchView({ type: 'progress' })
      return
    }
    if (update.state === 'error') {
      showProblem({
        kind: 'error',
        fileName: update.fileName,
        filePath: update.filePath,
        message: update.message ?? 'The saved texture could not be read.',
      }, updateProblemKey(update))
      return
    }

    if (update.width !== target.width || update.height !== target.height) {
      showProblem({
        kind: 'error',
        fileName: update.fileName,
        filePath: update.filePath,
        message: `This texture is ${update.width ?? '?'} × ${update.height ?? '?'}. The model uses ${target.width} × ${target.height}. Save it at ${target.width} × ${target.height} to update the preview.`,
      }, updateProblemKey(update))
      return
    }
    if (!update.dataUrl) {
      showProblem({
        kind: 'error',
        fileName: update.fileName,
        filePath: update.filePath,
        message: 'The saved texture was empty and the preview was not updated.',
      }, updateProblemKey(update))
      return
    }

    setPanel((current) => current.kind === 'error' ? current : {
      kind: 'reading',
      fileName: update.fileName,
      filePath: update.filePath,
      message: 'Updating the preview…',
    })

    let texture: THREE.Texture
    try {
      texture = await new THREE.TextureLoader().loadAsync(update.dataUrl)
    } catch {
      if (update.revision !== latestRevision.current) return
      showProblem({
        kind: 'error',
        fileName: update.fileName,
        filePath: update.filePath,
        message: 'The saved texture could not be opened. It may still be saving or the file may be damaged.',
      }, updateProblemKey(update))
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
    dispatchView({ type: 'save-succeeded' })
    setReloadPulse(appliedAt)
    setLastUpdatedAt(appliedAt)
    window.dispatchEvent(new CustomEvent('modly:texture-updated', {
      detail: {
        filePath: update.filePath,
        revision: update.revision,
        detectedAt: update.changedAt,
        savedAt: update.savedAt,
        appliedAt,
      },
    }))
  }, [showProblem])

  useEffect(() => {
    window.electron.texture.onChange(acceptUpdate)
    return () => window.electron.texture.offChange()
  }, [acceptUpdate])

  useEffect(() => {
    if (reloadPulse === null) return
    const timeout = window.setTimeout(() => setReloadPulse(null), 850)
    return () => window.clearTimeout(timeout)
  }, [reloadPulse])

  useEffect(() => {
    const hasProblem = panel.kind === 'error'
    if (!canDismissLiveTexturePanel(view, watching, hasProblem)) return
    const closeOnOutsideClick = (event: MouseEvent): void => {
      if (panelRef.current?.contains(event.target as Node)) return
      dismissDetails()
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      dismissDetails(true)
    }
    document.addEventListener('mousedown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [dismissDetails, panel.kind, view, watching])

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
    setLastUpdatedAt(null)
    setWatching(true)
    setPendingChoice(null)
    dispatchView({ type: 'watch-started' })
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
      showProblem({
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
      showProblem({
        kind: 'error',
        message: 'The model texture could not be prepared. Try again or watch a different file.',
      })
      return
    }
    if (!result.success) {
      showProblem({ kind: 'error', message: result.message })
      return
    }
    await beginWatching(target, result.update)
  }

  const watchDifferentFileFor = async (target: LiveTextureTarget): Promise<void> => {
    let choice: TextureWatchChoice
    try {
      choice = await window.electron.texture.chooseAndWatch()
    } catch {
      showProblem({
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
      showProblem({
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
    dispatchView({ type: 'stopped' })
    setReloadPulse(null)
    setLastUpdatedAt(null)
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

  const watchDifferentFile = (): void => {
    const target = activeTarget.current
    if (watching && target) {
      void watchDifferentFileFor(target)
      return
    }
    chooseTarget('different', watchDifferentFileFor)
  }

  const hasProblem = panel.kind === 'error'
  const compact = shouldShowLiveTexturePill(view, watching, hasProblem)
  const panelFilePath = 'filePath' in panel ? panel.filePath : undefined
  const currentFilePath = panelFilePath
    ?? (panel.kind === 'error' ? undefined : activeFilePath.current ?? undefined)
  const panelFileName = 'fileName' in panel ? panel.fileName : undefined
  const currentFileName = panelFileName
    ?? currentFilePath?.split(/[\\/]/).pop()
    ?? (hasProblem ? 'Texture problem' : 'Live texture')
  const detailTitle = hasProblem
    ? 'Texture not updated'
    : panel.kind === 'preparing'
      ? 'Preparing texture'
      : panel.kind === 'reading'
        ? 'Checking texture'
        : 'Live texture'
  const detailName = panel.kind === 'preparing'
    ? panel.label
    : panel.kind === 'idle'
      ? null
      : currentFileName
  const dotColour = hasProblem
    ? 'bg-red-400'
    : panel.kind === 'preparing' || panel.kind === 'reading'
      ? 'bg-amber-300'
      : watching
        ? 'bg-emerald-400'
        : 'bg-zinc-500'
  const showReloadPulse = reloadPulse !== null && panel.kind === 'watching'

  return (
    <div
      ref={panelRef}
      className="absolute bottom-10 right-4 z-20 flex max-w-[calc(100%_-_2rem)] flex-col items-end"
    >
      {compact ? (
        <button
          ref={pillRef}
          type="button"
          id="live-texture-pill"
          data-testid="texture-watch-pill"
          aria-expanded="false"
          aria-label={
            hasProblem
              ? `Texture not updated: ${currentFileName}. Open details.`
              : `Live texture: ${currentFileName}. Open details.`
          }
          title={hasProblem ? 'Texture not updated' : 'Live texture'}
          onClick={expandDetails}
          className={`flex h-8 max-w-[260px] items-center gap-2 rounded-full border px-3 text-[11px] font-medium shadow-lg backdrop-blur-sm transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/70 ${
            hasProblem
              ? 'border-red-500/60 bg-red-950/90 text-red-100 opacity-100 hover:bg-red-950'
              : 'border-zinc-700/50 bg-zinc-900/70 text-zinc-200 opacity-70 hover:bg-zinc-800/90 hover:text-white hover:opacity-100 focus-visible:opacity-100'
          }`}
        >
          <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
            {showReloadPulse && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-300 opacity-75" />
            )}
            <span className={`relative inline-flex h-2 w-2 rounded-full ${dotColour}`} />
          </span>
          <span className="truncate">{currentFileName}</span>
        </button>
      ) : (
        <section
          ref={detailsRef}
          id="live-texture-details"
          data-testid="texture-watch-panel"
          aria-label="Live texture"
          tabIndex={-1}
          className={`w-[360px] max-w-[calc(100vw_-_2rem)] overflow-hidden rounded-xl border shadow-xl backdrop-blur-sm focus:outline-none ${
            hasProblem
              ? 'border-red-500/60 bg-red-950/90'
              : 'border-zinc-700/50 bg-zinc-900/90'
          }`}
        >
          <div className="flex items-start gap-2.5 px-3 py-2.5">
            <span className="relative mt-1 flex h-2 w-2 shrink-0" aria-hidden="true">
              {showReloadPulse && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-300 opacity-75" />
              )}
              <span className={`relative inline-flex h-2 w-2 rounded-full ${dotColour}`} />
            </span>

            <div className="min-w-0 flex-1">
              <p className={`text-xs font-medium ${
                hasProblem ? 'text-red-100' : 'text-zinc-100'
              }`}>
                {detailTitle}
              </p>
              {detailName && (
                <p className={`mt-0.5 truncate text-[11px] ${
                  hasProblem ? 'text-red-200/80' : 'text-zinc-400'
                }`}>
                  {detailName}
                </p>
              )}
            </div>

            {(watching || hasProblem) && (
              <button
                type="button"
                data-testid="texture-watch-close"
                aria-label="Close live texture details"
                title="Close"
                onClick={() => dismissDetails(true)}
                className="-mr-1 -mt-1 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-800/80 hover:text-zinc-200"
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M5 5l14 14M19 5 5 19" />
                </svg>
              </button>
            )}
          </div>

          {panel.kind !== 'idle' && (
            <div
              data-testid="texture-watch-status"
              role={hasProblem ? 'alert' : 'status'}
              className={`border-t px-3 py-2.5 ${
                hasProblem ? 'border-red-500/30' : 'border-zinc-700/50'
              }`}
            >
              {currentFilePath && (
                <div className="mb-2">
                  <p className={`text-[10px] font-medium uppercase tracking-wide ${
                    hasProblem ? 'text-red-300/70' : 'text-zinc-500'
                  }`}>
                    File
                  </p>
                  <p
                    className={`mt-0.5 break-all text-[10px] leading-relaxed ${
                      hasProblem ? 'text-red-200/80' : 'text-zinc-300'
                    }`}
                    title={currentFilePath}
                  >
                    {currentFilePath}
                  </p>
                </div>
              )}

              {(watching || hasProblem) && (
                <p className={`mb-1 text-[10px] ${
                  hasProblem ? 'text-red-200/80' : 'text-zinc-400'
                }`}>
                  {lastUpdatedAt === null
                    ? 'Not updated yet'
                    : `Last updated ${timeLabel(lastUpdatedAt)}`}
                </p>
              )}

              {panel.kind === 'watching' ? (
                <p className="text-[10px] text-zinc-500">
                  Edit the file, then save.
                  {!textureVisible && ' Choose Solid to see changes.'}
                </p>
              ) : (
                <p className={`text-[10px] leading-relaxed ${
                  hasProblem ? 'text-red-200' : 'text-zinc-400'
                }`}>
                  {panel.message}
                </p>
              )}
            </div>
          )}

          <div className="flex items-center gap-2 border-t border-zinc-700/50 px-3 py-2.5">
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
              className={`rounded-lg px-3 py-1.5 text-[11px] font-medium transition-colors disabled:cursor-wait disabled:opacity-60 ${
                watching
                  ? 'text-zinc-300 hover:bg-zinc-800 hover:text-white'
                  : 'bg-violet-600 text-white hover:bg-violet-500'
              }`}
            >
              {watching ? 'Stop watching' : 'Watch model texture'}
            </button>

            <button
              type="button"
              data-testid="watch-different-texture-button"
              disabled={panel.kind === 'preparing'}
              onClick={watchDifferentFile}
              className="rounded-lg px-3 py-1.5 text-[11px] text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-white disabled:cursor-wait disabled:opacity-60"
            >
              Watch a different file…
            </button>
          </div>

          {pendingChoice && (
            <div
              data-testid="texture-target-choices"
              className="flex flex-wrap items-center gap-1 border-t border-zinc-700/50 px-3 py-2.5"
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
        </section>
      )}
    </div>
  )
}
