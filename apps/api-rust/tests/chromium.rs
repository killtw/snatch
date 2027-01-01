#![cfg(target_os = "linux")]

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use snatch_api::chromium::Chromium;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn attach(chromium: &mut Chromium) -> io::Result<String> {
    let target = chromium
        .command(None, "Target.createTarget", json!({ "url": "about:blank" }))
        .await?;
    let attached = chromium
        .command(
            None,
            "Target.attachToTarget",
            json!({ "targetId": target["targetId"], "flatten": true }),
        )
        .await?;
    Ok(attached["sessionId"].as_str().unwrap().to_owned())
}

async fn navigate(chromium: &mut Chromium, session: &str, url: &str) -> io::Result<Value> {
    chromium
        .command(Some(session), "Page.navigate", json!({ "url": url }))
        .await
}

async fn wait_for_text(
    chromium: &mut Chromium,
    session: &str,
    url: &str,
    selector: &str,
) -> io::Result<String> {
    let navigation = navigate(chromium, session, url).await?;
    assert!(navigation.get("errorText").is_none(), "{navigation}");
    let expression = format!("document.querySelector({})?.textContent", json!(selector));
    loop {
        let result = chromium
            .command(
                Some(session),
                "Runtime.evaluate",
                json!({ "expression": expression, "returnByValue": true }),
            )
            .await?;
        if let Some(text) = result["result"]["value"].as_str().filter(|s| !s.is_empty()) {
            return Ok(text.to_owned());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn profile_path(chromium: &mut Chromium, session: &str) -> io::Result<PathBuf> {
    let name = wait_for_text(chromium, session, "chrome://version/", "#profile_path").await?;
    let path = Path::new(name.trim());
    assert!(path.is_dir(), "missing browser profile: {path:?}");
    Ok(path.parent().unwrap().to_owned())
}

#[tokio::test]
#[ignore = "requires Linux namespaces and SNATCH_TEST_CHROMIUM; run explicitly in Ubuntu CI"]
async fn renders_with_sandbox_without_host_network_and_cleans_up() {
    let executable =
        PathBuf::from(std::env::var_os("SNATCH_TEST_CHROMIUM").expect("set SNATCH_TEST_CHROMIUM"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let check_fixture = async {
        let mut client = TcpStream::connect(address).await?;
        client.write_all(b"GET /probe HTTP/1.0\r\n\r\n").await?;
        let (mut connection, _) = listener.accept().await?;
        let mut request = [0; b"GET /probe HTTP/1.0\r\n\r\n".len()];
        connection.read_exact(&mut request).await?;
        assert_eq!(&request, b"GET /probe HTTP/1.0\r\n\r\n");
        connection
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .await?;
        let mut response = String::new();
        drop(connection);
        client.read_to_string(&mut response).await?;
        assert!(response.ends_with("\r\n\r\nok"));
        Ok::<_, io::Error>(())
    };
    tokio::time::timeout(Duration::from_secs(2), check_fixture)
        .await
        .unwrap()
        .unwrap();

    let profile = Chromium::run(&executable, Duration::from_secs(30), async |chromium| {
        let session = attach(chromium).await?;
        let html = r#"<!doctype html><article></article><script>
          setTimeout(() => {
            const title = document.createElement('h1');
            title.textContent = ['isolated', 'Chromium', 6 * 7].join(' ');
            document.querySelector('article').append(title);
          }, 25);
        </script>"#;
        let url = format!(
            "data:text/html,{}",
            utf8_percent_encode(html, NON_ALPHANUMERIC)
        );
        let title = wait_for_text(chromium, &session, &url, "article > h1").await?;
        assert_eq!(title, "isolated Chromium 42");

        let sandbox = wait_for_text(chromium, &session, "chrome://sandbox/", "#evaluation").await?;
        assert_eq!(sandbox, "You are adequately sandboxed.");

        // Top-level navigation avoids CORS and mixed-content checks masking a live connection.
        let response = navigate(chromium, &session, &format!("http://{address}/probe")).await?;
        assert!(
            matches!(
                response["errorText"].as_str(),
                Some(
                    "net::ERR_ADDRESS_UNREACHABLE"
                        | "net::ERR_CONNECTION_REFUSED"
                        | "net::ERR_INTERNET_DISCONNECTED"
                )
            ),
            "unexpected network result: {response}"
        );
        profile_path(chromium, &session).await
    })
    .await
    .unwrap();
    assert!(!profile.exists(), "browser profile survived normal exit");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err(),
        "Chromium connected to the host fixture"
    );

    let mut timed_out_profile = None;
    let error = Chromium::run(&executable, Duration::from_secs(8), async |chromium| {
        let session = attach(chromium).await?;
        timed_out_profile = Some(profile_path(chromium, &session).await?);
        chromium
            .command(
                Some(&session),
                "Runtime.evaluate",
                json!({ "expression": "while (true) {}" }),
            )
            .await
    })
    .await
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    let timed_out_profile = timed_out_profile.expect("second Chromium never became ready");
    assert_ne!(timed_out_profile, profile);
    assert!(
        !timed_out_profile.exists(),
        "browser profile survived timeout"
    );
}
