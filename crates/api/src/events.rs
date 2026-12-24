//! What the core tells the UI, by the names the UI listens for (docs/development.md#界面).

use serde::Serialize;
use ts_rs::TS;

macro_rules! ui_events {
    ($(
        $(#[doc = $doc:literal])*
        $event:ident = $name:literal [$to:ident];
    )*) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum UiEvent {
            $($(#[doc = $doc])* $event,)*
        }

        impl UiEvent {
            pub const ALL: &[UiEvent] = &[$(UiEvent::$event,)*];

            pub const fn name(self) -> &'static str {
                match self {
                    $(UiEvent::$event => $name,)*
                }
            }

            /// Whether phones hear of it as the window does.
            pub const fn to_phones(self) -> bool {
                match self {
                    $(UiEvent::$event => ui_events!(@phones $to),)*
                }
            }
        }
    };
    (@phones phones) => { true };
    (@phones window) => { false };
}

// `phones`: phones show it too. `window`: only the window has it.
ui_events! {
    /// Something of what the UI shows may have changed, so it reads that again.
    Changed = "changed" [phones];
    /// With what finished, while the window is in front; otherwise the system notifies.
    CrawlFinished = "crawl-finished" [phones];
    DraftsFinished = "drafts-finished" [phones];
    MatchingFinished = "matching-finished" [phones];
    /// With the name of the phone asking to pair, or null once it no longer asks.
    PhonePairing = "phone-pairing" [window];
    /// With what the notification the user clicked is about, to be shown.
    NotificationOpened = "notification-opened" [window];
    /// The daily backup found the database damaged.
    DatabaseDamaged = "database-damaged" [window];
}

/// What a system notification is about.
#[derive(Debug, Clone, Copy, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Notified {
    Replies,
    Todos,
    Crawls,
    Drafts,
    Matching,
}

/// The names, for the UI's `listen`.
pub(crate) fn typescript() -> String {
    let names = UiEvent::ALL
        .iter()
        .map(|event| format!("{:?}", event.name()))
        .collect::<Vec<_>>()
        .join(" | ");
    format!("export type UiEvent = {names};\n\n")
}
