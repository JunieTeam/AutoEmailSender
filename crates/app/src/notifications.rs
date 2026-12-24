//! The app's system notifications, and the system's permission to show them
//! (docs/design.md#桌面应用). `tauri-plugin-notification` shows them, but on the desktop its
//! permission calls always answer granted, so macOS is asked here.

use api::notifications::NotificationPermission;
use api::{CallError, Notified, UiEvent};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

/// Where a notification keeps what it is about.
const ABOUT: &str = "about";

/// Has a click on a notification open the window, at what the notification is about.
pub fn init(app: &AppHandle) -> tauri_plugin_notification::Result<()> {
    let ui = app.clone();
    app.notification().on_action(move |action| {
        if action.action_id() != "tap" {
            return;
        }
        crate::show(&ui);
        let about = action.notification().and_then(|n| n.extra().get(ABOUT));
        if let Some(about) = about
            && let Err(e) = ui.emit(UiEvent::NotificationOpened.name(), about)
        {
            tracing::warn!("tell what a clicked notification is about: {e}");
        }
    })
}

/// Shows a notification; `about` is what clicking it opens the window at.
pub fn notify(
    app: &AppHandle,
    about: Option<Notified>,
    title: &str,
    body: Option<&str>,
) -> tauri_plugin_notification::Result<()> {
    let mut notification = app.notification().builder().title(title);
    if let Some(body) = body {
        notification = notification.body(body);
    }
    if let Some(about) = about {
        notification = notification.extra(ABOUT, about);
    }
    notification.show()
}

/// Whether the system shows the app's notifications.
#[tauri::command]
pub async fn notification_permission() -> Result<NotificationPermission, CallError> {
    crate::logged("notification_permission", system::permission().await)
}

/// Asks the system to show the app's notifications; answers once the user has chosen.
#[tauri::command]
pub async fn request_notification_permission() -> Result<NotificationPermission, CallError> {
    crate::logged("request_notification_permission", system::request().await)
}

/// Opens the app's page in the system's notification settings.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn open_notification_settings(app: tauri::AppHandle) -> Result<(), CallError> {
    use tauri_plugin_opener::OpenerExt;
    let url = format!(
        "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={}",
        app.config().identifier
    );
    let opened = app.opener().open_url(url, None::<&str>).map_err(|e| {
        CallError::external(
            failure::Failure::new("未能打开系统设置，请在系统设置的“通知”里找到 Auto Email Sender"),
            e,
        )
    });
    crate::logged("open_notification_settings", opened)
}

#[cfg(not(target_os = "macos"))]
mod system {
    use api::CallError;
    use api::notifications::NotificationPermission;

    // Windows shows notifications without asking first.
    pub async fn permission() -> Result<NotificationPermission, CallError> {
        Ok(NotificationPermission::Unsupported)
    }

    pub async fn request() -> Result<NotificationPermission, CallError> {
        Ok(NotificationPermission::Unsupported)
    }
}

#[cfg(target_os = "macos")]
mod system {
    use std::ptr::NonNull;
    use std::sync::{Mutex, PoisonError};

    use api::CallError;
    use api::notifications::NotificationPermission;
    use block2::RcBlock;
    use failure::Failure;
    use objc2::rc::Retained;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSBundle, NSError};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNAuthorizationStatus, UNNotificationSettings,
        UNUserNotificationCenter,
    };
    use tokio::sync::oneshot;

    /// The system let go of its handler without calling it.
    fn unanswered() -> CallError {
        CallError::external(
            Failure::new("未能读取系统的通知设置，请稍后重试"),
            "the notification center did not answer",
        )
    }

    /// The notification center needs the app's bundle. A bare executable, as `pnpm dev` runs, has
    /// none, and asking for the center then raises an exception that ends the process.
    fn center() -> Option<Retained<UNUserNotificationCenter>> {
        NSBundle::mainBundle()
            .bundlePath()
            .to_string()
            .ends_with(".app")
            .then(UNUserNotificationCenter::currentNotificationCenter)
    }

    pub async fn permission() -> Result<NotificationPermission, CallError> {
        let (sender, receiver) = oneshot::channel();
        // The center and the handler stay on this thread; only the answer is awaited.
        {
            let Some(center) = center() else {
                return Ok(NotificationPermission::Unsupported);
            };
            // Called once, on a thread of the system's.
            let sender = Mutex::new(Some(sender));
            let done = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
                #[expect(unsafe_code, reason = "the system's settings, valid during the call")]
                let status = unsafe { settings.as_ref() }.authorizationStatus();
                let sender = sender.lock().unwrap_or_else(PoisonError::into_inner).take();
                if let Some(sender) = sender {
                    // The receiver is gone only when the window stopped waiting.
                    let _ = sender.send(status);
                }
            });
            center.getNotificationSettingsWithCompletionHandler(&done);
        }
        let status = receiver.await.map_err(|_| unanswered())?;
        Ok(match status {
            UNAuthorizationStatus::NotDetermined => NotificationPermission::NotAsked,
            UNAuthorizationStatus::Denied => NotificationPermission::Denied,
            // Authorized, or provisionally, quietly in the notification center.
            _ => NotificationPermission::Allowed,
        })
    }

    pub async fn request() -> Result<NotificationPermission, CallError> {
        let (sender, receiver) = oneshot::channel();
        {
            let Some(center) = center() else {
                return Ok(NotificationPermission::Unsupported);
            };
            let sender = Mutex::new(Some(sender));
            let done = RcBlock::new(move |_granted: Bool, error: *mut NSError| {
                #[expect(unsafe_code, reason = "the system's error, valid during the call")]
                let error = unsafe { error.as_ref() }.map(|error| {
                    format!(
                        "{} ({} {})",
                        error.localizedDescription(),
                        error.domain(),
                        error.code()
                    )
                });
                let sender = sender.lock().unwrap_or_else(PoisonError::into_inner).take();
                if let Some(sender) = sender {
                    let _ = sender.send(error);
                }
            });
            // Asks the user only the first time; afterwards answers with the choice made.
            center.requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                &done,
            );
        }
        if let Some(error) = receiver.await.map_err(|_| unanswered())? {
            return Err(CallError::external(
                Failure::new(
                    "未能向系统请求通知权限，请在系统设置的“通知”里允许 Auto Email Sender",
                ),
                error,
            ));
        }
        // The answer is only yes or no; the settings tell which of the states the page shows.
        permission().await
    }
}
