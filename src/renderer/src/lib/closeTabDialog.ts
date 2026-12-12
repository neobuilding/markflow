import { confirmWithLock } from '../store/ui'
import type { t } from '../i18n'

/** The app's typed translator (narrow key union), imported from the i18n module. */
type TFunction = typeof t

// ADR-0040 §3 decision 6: a pure options builder for the aggregate close-window prompt.
// `dialog.confirm` only supports {message, okText, cancelText}; buttons/defaultId/cancelId
// are fixed in the main-process handler and are intentionally not part of this contract.

export function closeTabsDialogOptions(titles: string[], t: TFunction) {
  return {
    message: titles.length
      ? t('app.unsavedCloseTabs', { titles: titles.join(', ') })
      : t('app.unsavedCloseWorkspace'),
    okText: t('app.confirmDiscard'),
    cancelText: t('app.confirmKeep'),
  }
}

/** Ask for a single-tab close. Returns true only when the user chose Discard. */
export function showCloseTabDialog(title: string, t: TFunction): Promise<boolean> {
  return confirmWithLock({
    message: t('tab.unsaved', { title }),
    okText: t('app.confirmDiscard'),
    cancelText: t('app.confirmKeep'),
  })
}

/** Ask for the aggregate window-close prompt (Cancel vetoes the whole close). */
export function showCloseAllTabsDialog(titles: string[], t: TFunction): Promise<boolean> {
  return confirmWithLock(closeTabsDialogOptions(titles, t))
}
