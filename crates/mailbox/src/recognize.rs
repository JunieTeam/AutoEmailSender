//! What the domain of a mailbox tells of it (docs/design.md#邮箱): the provider hosting it, by the
//! servers its mail goes to, or its own servers, under the names they mostly have.

use std::time::Duration;

use futures_util::stream::{FuturesOrdered, StreamExt};
use net::Net;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt};
use transport::{Security, Server, connect};
use ts_rs::TS;

use crate::imap::encrypted;
use crate::providers;

/// How long one server gets to connect and greet; a name that leads nowhere may take as long.
const PATIENCE: Duration = Duration::from_secs(6);

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(rename = "RecognizedMailbox")]
pub enum Recognized {
    /// Hosted by this provider of the table.
    Provider { id: &'static str },
    /// Servers that answered.
    Servers { smtp: Server, imap: Server },
}

/// `exchanges` are the servers the mail of `domain` goes to, in lowercase.
pub async fn recognize(net: &Net, domain: &str, exchanges: &[String]) -> Option<Recognized> {
    if let Some(provider) = providers::hosting(exchanges) {
        return Some(Recognized::Provider { id: provider.id });
    }
    let hosted = providers::coremail(exchanges).map(|host| (host.to_owned(), host.to_owned()));
    let own = [
        (format!("smtp.{domain}"), format!("imap.{domain}")),
        (format!("mail.{domain}"), format!("mail.{domain}")),
        (domain.to_owned(), domain.to_owned()),
    ];
    let tls = |host: String, port| Server {
        host: host.into(),
        port,
        security: Security::Tls,
    };
    // All at once, the first in this order that works taken as soon as those before it failed.
    let mut tries: FuturesOrdered<_> = hosted
        .into_iter()
        .chain(own)
        .map(async |(smtp, imap)| working(net, tls(smtp, 465), tls(imap, 993)).await)
        .collect();
    while let Some(found) = tries.next().await {
        if found.is_some() {
            return found;
        }
    }
    None
}

/// The two servers, if both are what they should be.
async fn working(net: &Net, smtp: Server, imap: Server) -> Option<Recognized> {
    let sending = async {
        let tcp = connect::connect(net, &smtp.host, smtp.port).await.ok()?;
        connect::encrypt(net, &smtp.host, tcp).await.ok()
    };
    let receiving = async { encrypted(net, &imap).await.ok() };
    let (sends, receives) = tokio::join!(greets(sending, b"220"), greets(receiving, b"* OK"));
    (sends && receives).then_some(Recognized::Servers { smtp, imap })
}

async fn greets<S: AsyncRead + Unpin>(
    connection: impl Future<Output = Option<S>>,
    greeting: &[u8],
) -> bool {
    let greeted = async {
        let mut first = vec![0; greeting.len()];
        connection.await?.read_exact(&mut first).await.ok()?;
        Some(first == greeting)
    };
    matches!(
        tokio::time::timeout(PATIENCE, greeted).await,
        Ok(Some(true))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn servers_count_when_both_greet_with_a_trusted_certificate() {
        let pki = fakemail::pki();
        let net = Net::new(vec![pki.root.clone()]).unwrap();
        let (smtp, _) = fakemail::smtp(&pki, false).await;
        let (imap, _) = fakemail::imap(&pki, false).await;
        let at = |port| Server {
            host: "localhost".into(),
            port,
            security: Security::Tls,
        };
        assert_eq!(
            working(&net, at(smtp), at(imap)).await,
            Some(Recognized::Servers {
                smtp: at(smtp),
                imap: at(imap)
            })
        );
        // Something else than a mail server for sending.
        assert_eq!(working(&net, at(imap), at(imap)).await, None);
        // A certificate the app does not trust, as of a name pointed at another's server.
        let stranger = Net::new(Vec::new()).unwrap();
        assert_eq!(working(&stranger, at(smtp), at(imap)).await, None);
    }
}
