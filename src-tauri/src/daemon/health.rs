// SPDX-License-Identifier: GPL-3.0-or-later
//! Minimal blocking HTTP/1.1 probe for the daemon's `GET /api/health` (loopback only, no deps).

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Health {
    pub ok: bool,
    pub service: String,
}

/// The daemon's service name in `/api/health`.
pub const SERVICE: &str = "@dkg-mini/daemon";

/// `GET http://127.0.0.1:<port>/api/health`. `None` on any connection, HTTP or JSON failure.
pub fn probe(port: u16, timeout: Duration) -> Option<Health> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut raw = Vec::with_capacity(1024);
    // The body is small; cap the read so a wrong listener cannot make us buffer much.
    stream.take(64 * 1024).read_to_end(&mut raw).ok()?;
    parse_response(&raw)
}

/// Parses a raw HTTP response: status 200 and a JSON body with `ok` and `service`.
pub fn parse_response(raw: &[u8]) -> Option<Health> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..split]).ok()?;
    let mut lines = head.split("\r\n");
    let status = lines.next()?;
    if status.split_whitespace().nth(1)? != "200" {
        return None;
    }
    let chunked = lines.any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    let body = &raw[split + 4..];
    let body = if chunked {
        dechunk(body)?
    } else {
        body.to_vec()
    };
    let json: serde_json::Value = serde_json::from_slice(&body).ok()?;
    Some(Health {
        ok: json.get("ok")?.as_bool()?,
        service: json
            .get("service")
            .and_then(|s| s.as_str())
            .unwrap_or_default()
            .to_string(),
    })
}

fn dechunk(mut body: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = body.windows(2).position(|w| w == b"\r\n")?;
        let size_str = std::str::from_utf8(&body[..line_end]).ok()?;
        let size = usize::from_str_radix(size_str.split(';').next()?.trim(), 16).ok()?;
        body = &body[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if body.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_content_length_response() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 44\r\n\r\n{\"ok\":true,\"service\":\"@dkg-mini/daemon\"}";
        assert_eq!(
            parse_response(raw),
            Some(Health {
                ok: true,
                service: SERVICE.into()
            })
        );
    }

    #[test]
    fn parses_chunked_response() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nb\r\n{\"ok\":false\r\n1\r\n}\r\n0\r\n\r\n";
        assert_eq!(
            parse_response(raw),
            Some(Health {
                ok: false,
                service: String::new()
            })
        );
    }

    #[test]
    fn rejects_non_200_and_garbage() {
        assert_eq!(
            parse_response(b"HTTP/1.1 401 Unauthorized\r\n\r\n{\"ok\":true}"),
            None
        );
        assert_eq!(
            parse_response(b"HTTP/1.1 200 OK\r\n\r\n<html>"),
            None
        );
        assert_eq!(parse_response(b"SSH-2.0-OpenSSH"), None);
    }

    #[test]
    fn probe_reads_a_real_socket() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = s.read(&mut buf).unwrap();
            let body = "{\"ok\":true,\"service\":\"@dkg-mini/daemon\"}";
            write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let health = probe(port, Duration::from_secs(2)).unwrap();
        assert!(health.ok);
        assert_eq!(health.service, SERVICE);
        server.join().unwrap();
    }

    #[test]
    fn probe_of_closed_port_is_none() {
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        assert_eq!(probe(port, Duration::from_millis(300)), None);
    }
}
