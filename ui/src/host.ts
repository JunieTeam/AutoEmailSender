import { isTauri } from "@tauri-apps/api/core";
import { UiError } from "@/api/call";

/**
 * Whether the page runs in the desktop app, not on a phone through the relay, where what only the
 * computer does is not shown: files saved there, its updates and settings (docs/ui.md).
 */
export const desktop = import.meta.env.MODE !== "phone";

/** A part of the interface loaded when first needed, which a phone gets over the network. */
export function loaded<T>(part: Promise<T>): Promise<T> {
  return part.catch((error: unknown) => {
    throw desktop ? error : new UiError("页面未加载完整，请检查手机的网络后重新加载");
  });
}

/**
 * docs/ui.md#布局: the height in px of the band at the top of the macOS app's window, where the
 * window's buttons sit, centred 16px down; the page keeps clear of it, and dragging it moves the
 * window. 0 elsewhere.
 */
export const titleBar = isTauri() && navigator.userAgent.includes("Mac") ? 32 : 0;

/**
 * Lets the macOS window be moved by dragging the element, and zoomed by double-clicking it: only
 * where nothing covers it, or with `deep`, anywhere in it but on what can be clicked.
 */
export function dragsWindow(deep?: "deep") {
  return titleBar > 0 ? { "data-tauri-drag-region": deep ?? "" } : {};
}
