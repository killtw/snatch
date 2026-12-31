use std::sync::Arc;

use rcgen::generate_simple_self_signed;
use snatch_article::transport::{HttpClient, PinnedRequest, RequestMethod, TransferBudget};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpListener,
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{ServerConfig, crypto::aws_lc_rs, pki_types::PrivatePkcs8KeyDer},
};
use url::Url;

async fn exchange(mut stream: impl AsyncRead + AsyncWrite + Unpin, response: &[u8]) -> String {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(stream.read_u8().await.unwrap());
    }
    stream.write_all(response).await.unwrap();
    String::from_utf8(request).unwrap()
}

fn request(url: String) -> PinnedRequest {
    PinnedRequest {
        url: Url::parse(&url).unwrap(),
        addresses: vec!["127.0.0.1".parse().unwrap()],
        method: RequestMethod::Get,
        headers: Default::default(),
        limit: 128,
    }
}

#[tokio::test]
async fn preserves_authority_and_leaves_redirects_to_the_caller() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        exchange(
            socket,
            b"HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 9999\r\n\r\n",
        )
        .await
    });
    let response = HttpClient::new([])
        .read(
            request(format!("http://fixture.invalid:{port}//feed?a=%2B")),
            &TransferBudget::new(0),
        )
        .await
        .unwrap();
    assert_eq!(response.status, 302);
    assert_eq!(response.headers["location"], "/next");
    assert!(response.body.is_empty());
    let received = server.await.unwrap();
    assert!(received.starts_with("GET //feed?a=%2B HTTP/1.1\r\n"));
    assert!(received.contains(&format!("\r\nhost: fixture.invalid:{port}\r\n")));
}

#[tokio::test]
async fn verifies_tls_chain_and_hostname_and_sends_original_sni() {
    let identity = generate_simple_self_signed(vec!["fixture.invalid".into()]).unwrap();
    let cert = identity.cert.der().clone();
    let config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.clone()],
            PrivatePkcs8KeyDer::from(identity.signing_key.serialize_der()).into(),
        )
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let (socket, _) = listener.accept().await.unwrap();
            assert!(acceptor.accept(socket).await.is_err());
        }
        let (socket, _) = listener.accept().await.unwrap();
        let stream = acceptor.accept(socket).await.unwrap();
        assert_eq!(stream.get_ref().1.server_name(), Some("fixture.invalid"));
        exchange(stream, b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK").await
    });
    let endpoint = |host| request(format!("https://{host}:{port}/"));
    let budget = TransferBudget::new(2);
    let untrusted = HttpClient::new([])
        .read(endpoint("fixture.invalid"), &budget)
        .await;
    assert!(untrusted.is_err());
    let client = HttpClient::new([cert]);
    assert!(
        client
            .read(endpoint("wrong.invalid"), &budget)
            .await
            .is_err()
    );
    assert_eq!(
        client
            .read(endpoint("fixture.invalid"), &budget)
            .await
            .unwrap()
            .body,
        b"OK"
    );
    assert!(
        server
            .await
            .unwrap()
            .contains(&format!("\r\nhost: fixture.invalid:{port}\r\n"))
    );
}
