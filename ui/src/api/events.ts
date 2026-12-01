import { type EventCallback, emit as emitEvent, listen as listenEvent } from "@tauri-apps/api/event";
import type { UiEvent } from "./types";

// What the core tells the UI (crates/api/src/events.rs), by names the type checker knows.

export function listen<T = null>(event: UiEvent, handler: EventCallback<T>) {
  return listenEvent<T>(event, handler);
}

export function emit(event: UiEvent) {
  return emitEvent(event);
}
