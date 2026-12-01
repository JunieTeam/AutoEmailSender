//! What the core tells the UI, by the names the UI listens for (docs/development.md#界面).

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

// `phones`: phones show it too. `window`: only the window has it, or phones hear of it elsewhere.
ui_events! {
    AccountChanged = "account-changed" [phones];
    SendingChanged = "sending-changed" [phones];
    Received = "received" [phones];
    ReplyProcessingChanged = "reply-processing-changed" [phones];
    TodosChanged = "todos-changed" [phones];
    MatchingChanged = "matching-changed" [phones];
    TasksChanged = "tasks-changed" [phones];
    CrawlChanged = "crawl-changed" [phones];
    TrackingChanged = "tracking-changed" [phones];
    /// With what finished, while the window is in front; otherwise the system notifies.
    CrawlFinished = "crawl-finished" [phones];
    DraftsFinished = "drafts-finished" [phones];
    MatchingFinished = "matching-finished" [phones];
    AgentRequestsChanged = "agent-requests-changed" [window];
    /// An Agent or a phone called an operation. Phones hear of an Agent's call where it is made,
    /// so that a phone does not hear about its own.
    CalledElsewhere = "called-elsewhere" [window];
    PhonesChanged = "phones-changed" [window];
    /// With the name of the phone asking to pair, or null once it no longer asks.
    PhonePairing = "phone-pairing" [window];
    UpdateChanged = "update-changed" [window];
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
