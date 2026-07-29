export type LiveTexturePanelMode = 'collapsed' | 'expanded' | 'error'

export interface LiveTexturePanelView {
  mode: LiveTexturePanelMode
  problemKey: string | null
}

export type LiveTexturePanelViewAction =
  | { type: 'watch-started' }
  | { type: 'expand' }
  | { type: 'dismiss' }
  | { type: 'progress' }
  | { type: 'problem'; problemKey: string }
  | { type: 'save-succeeded' }
  | { type: 'stopped' }

export const initialLiveTexturePanelView: LiveTexturePanelView = {
  mode: 'expanded',
  problemKey: null,
}

export function reduceLiveTexturePanelView(
  view: LiveTexturePanelView,
  action: LiveTexturePanelViewAction,
): LiveTexturePanelView {
  switch (action.type) {
    case 'watch-started':
      return { mode: 'collapsed', problemKey: null }
    case 'expand':
      return { ...view, mode: 'expanded' }
    case 'dismiss':
      return { ...view, mode: 'collapsed' }
    case 'progress':
      return view
    case 'problem':
      if (view.problemKey === action.problemKey) return view
      return { mode: 'error', problemKey: action.problemKey }
    case 'save-succeeded':
      return {
        mode: view.mode === 'error' ? 'collapsed' : view.mode,
        problemKey: null,
      }
    case 'stopped':
      return { mode: 'expanded', problemKey: null }
  }
}

export function shouldShowLiveTexturePill(
  view: LiveTexturePanelView,
  watching: boolean,
  hasProblem: boolean,
): boolean {
  return view.mode === 'collapsed' && (watching || hasProblem)
}

export function canDismissLiveTexturePanel(
  view: LiveTexturePanelView,
  watching: boolean,
  hasProblem: boolean,
): boolean {
  return view.mode !== 'collapsed' && (watching || hasProblem)
}
