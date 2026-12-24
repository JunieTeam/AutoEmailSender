import { invoke } from "@tauri-apps/api/core";
import type {
  DailyBackups,
  ExportMentors,
  NotificationPermission,
  Release,
  RestoreInfo,
  StartupFailure,
  UpdateStatus,
} from "@/api/types";

// Commands of the desktop app itself (crates/app), beside the core's operations in call.ts. They
// reject with a `CallError`, as calls do.

/** Why the core could not start, or null when it is running. */
export function startupFailure(): Promise<StartupFailure | null> {
  return invoke<StartupFailure | null>("startup_failure");
}

/** Asks where to save the logs and saves them there; false when the user cancels. */
export function exportLogs(): Promise<boolean> {
  return invoke<boolean>("export_logs");
}

/** Saves the log lines of one crawl where the user chooses; false when canceled. */
export function exportCrawlLog(id: number): Promise<boolean> {
  return invoke<boolean>("export_crawl_log", { id });
}

/** Where the app keeps its data. */
export function dataLocation(): Promise<string> {
  return invoke<string>("data_location");
}

/** Opens the data directory in Finder or Explorer. */
export function openDataLocation(): Promise<void> {
  return invoke<void>("open_data_location");
}

/** Saves a mentor table where the user chooses; false when canceled. */
export function exportMentors(input: ExportMentors, fileName: string): Promise<boolean> {
  return invoke<boolean>("export_mentors", { input, fileName });
}

/** Reads the system's login item, including changes made outside the app. */
export function autostartEnabled(): Promise<boolean> {
  return invoke<boolean>("autostart_enabled");
}

/** Updates the system's login item; login launches stay in the background. */
export function setAutostart(enabled: boolean): Promise<void> {
  return invoke<void>("set_autostart", { enabled });
}

/** Whether the system shows the app's notifications (docs/design.md#桌面应用). */
export function notificationPermission(): Promise<NotificationPermission> {
  return invoke<NotificationPermission>("notification_permission");
}

/** Asks the system to show the app's notifications; resolves once the user has chosen. */
export function requestNotificationPermission(): Promise<NotificationPermission> {
  return invoke<NotificationPermission>("request_notification_permission");
}

/** Opens the app's page in the system's notification settings, on macOS. */
export function openNotificationSettings(): Promise<void> {
  return invoke<void>("open_notification_settings");
}

/** Saves a backup where the user chooses; false when canceled. */
export function exportBackup(): Promise<boolean> {
  return invoke<boolean>("export_backup");
}

/** The backups made each day on this computer. */
export function dailyBackups(): Promise<DailyBackups> {
  return invoke<DailyBackups>("daily_backups");
}

/** Stages and checks the daily backup made then. */
export function prepareDailyRestore(madeAt: number): Promise<RestoreInfo> {
  return invoke<RestoreInfo>("prepare_daily_restore", { madeAt });
}

/** Stages and checks the selected backup; null when canceled. */
export function prepareRestore(): Promise<RestoreInfo | null> {
  return invoke<RestoreInfo | null>("prepare_restore");
}

/** Downloads and checks the cloud backup, staged for restoreBackup like a chosen file. */
export function prepareCloudRestore(): Promise<RestoreInfo> {
  return invoke<RestoreInfo>("prepare_cloud_restore");
}

/** Discards the unconfirmed restore. */
export function cancelRestore(): Promise<void> {
  return invoke<void>("cancel_restore");
}

/** Backs up current data and restarts to install the restore shown, known by its exportedAt. */
export function restoreBackup(exportedAt: number): Promise<void> {
  return invoke<void>("restore_backup", { exportedAt });
}

/** Sets the damaged data aside and restarts the app as new. */
export function startOver(): Promise<void> {
  return invoke<void>("start_over");
}

/** The desktop app's update state. */
export function updateStatus(): Promise<UpdateStatus> {
  return invoke<UpdateStatus>("update_status");
}

/** Whether the official server has turned this version away. */
export function serviceOutdated(): Promise<boolean> {
  return invoke<boolean>("service_outdated");
}

/** The versions up to the running one, newest first. */
export function changelog(): Promise<Release[]> {
  return invoke<Release[]>("changelog");
}

/** Checks now; automatic checks run in Rust even with no visible window. */
export function checkUpdate(): Promise<UpdateStatus> {
  return invoke<UpdateStatus>("check_update");
}

/** Downloads and verifies the update; progress is available through updateStatus. */
export function downloadUpdate(): Promise<void> {
  return invoke<void>("download_update");
}

/** Installs the verified package and restarts the app. */
export function restartUpdate(): Promise<void> {
  return invoke<void>("restart_update");
}
