//! Looking up which servers take the mail of a domain.

use std::{future::Future, io, net::SocketAddr, pin::Pin, time::Duration};

use hickory_resolver::Resolver;
use hickory_resolver::net::NetError;
use hickory_resolver::net::runtime::{RuntimeProvider, TokioRuntimeProvider as Tokio};
use hickory_resolver::proto::rr::RData;
use socket2::{Domain, Socket, Type};

/// The servers the mail of `domain` goes to, in lowercase; none when it takes no mail or does not
/// exist. MX records alone count: through a system proxy that answers with fake addresses, every name
/// has an A record. A domain may take mail at its A record instead, but so few do that a missing MX
/// more likely means a mistyped address.
pub async fn mail_servers(domain: &str) -> Result<Vec<String>, NetError> {
    // Built for each lookup, so that it follows the system's DNS settings as networks change.
    let resolver = Resolver::builder(Sockets::default())?.build()?;
    // Fully qualified, so that the system's search domains are not tried.
    match resolver.mx_lookup(format!("{domain}.").as_str()).await {
        Ok(mx) => Ok(mx
            .answers()
            .iter()
            .filter_map(|r| match &r.data {
                // A domain that takes no mail says so with the single exchange "." (RFC 7505).
                RData::MX(mx) if !mx.exchange.is_root() => {
                    let name = mx.exchange.to_ascii().to_ascii_lowercase();
                    Some(name.trim_end_matches('.').to_owned())
                }
                _ => None,
            })
            .collect()),
        // Also when the domain does not exist.
        Err(e) if e.is_no_records_found() => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// Tokio's sockets, but the system binds the UDP ones as they first send. One bound beforehand can
/// be sent to by anyone, so Windows asks the user whether to let the app through its firewall.
#[derive(Clone, Default)]
struct Sockets(Tokio);

type Opening<S> = Pin<Box<dyn Future<Output = io::Result<S>> + Send>>;

impl RuntimeProvider for Sockets {
    type Handle = <Tokio as RuntimeProvider>::Handle;
    type Timer = <Tokio as RuntimeProvider>::Timer;
    type Udp = <Tokio as RuntimeProvider>::Udp;
    type Tcp = <Tokio as RuntimeProvider>::Tcp;

    fn create_handle(&self) -> Self::Handle {
        self.0.create_handle()
    }

    fn connect_tcp(
        &self,
        server: SocketAddr,
        local: Option<SocketAddr>,
        timeout: Option<Duration>,
    ) -> Opening<Self::Tcp> {
        self.0.connect_tcp(server, local, timeout)
    }

    fn bind_udp(&self, _local: SocketAddr, server: SocketAddr) -> Opening<Self::Udp> {
        Box::pin(async move {
            let socket = Socket::new(Domain::for_address(server), Type::DGRAM, None)?;
            socket.set_nonblocking(true)?;
            Self::Udp::from_std(socket.into())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_socket_is_not_bound_before_it_sends() {
        let local = "0.0.0.0:0".parse().unwrap();
        let server = "127.0.0.1:53".parse().unwrap();
        let socket = Sockets::default().bind_udp(local, server).await.unwrap();
        // Windows gives an unbound socket no address at all.
        assert_eq!(socket.local_addr().map_or(0, |a| a.port()), 0);
    }
}
