use std::ffi::OsString;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use rustix::io::fcntl_dupfd_cloexec;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::time::{Instant, timeout, timeout_at};

const MAX_FRAME: u64 = 16 * 1024 * 1024;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(1);

/// A private CDP connection. Match pipelined responses by command ID.
pub struct Chromium {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
    next_id: u64,
    incoming: Vec<u8>,
}

impl Chromium {
    /// Run one job in a fresh profile and network and PID namespaces.
    /// The deadline covers browser startup and the job. Cleanup has a separate grace period.
    /// `executable` must be the absolute path to a trusted Chromium binary.
    pub async fn run<T>(
        executable: &Path,
        deadline: Duration,
        job: impl AsyncFnOnce(&mut Self) -> io::Result<T>,
    ) -> io::Result<T> {
        if !executable.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Chromium executable path must be absolute",
            ));
        }
        let expires = Instant::now() + deadline;
        let profile = tempfile::tempdir()?;
        let log_path = profile.path().join("chromium.log");
        let log = std::fs::File::create(&log_path)?;
        let (mut child, mut cdp) = Self::launch(executable, profile.path(), log)?;
        let result = timeout_at(expires, async {
            cdp.command(None, "Browser.getVersion", json!({}))
                .await
                .map_err(|err| {
                    let mut log = Vec::new();
                    if let Ok(file) = std::fs::File::open(&log_path) {
                        let _ = file.take(4096).read_to_end(&mut log);
                    }
                    io::Error::new(
                        err.kind(),
                        format!("Chromium startup: {err}\n{}", String::from_utf8_lossy(&log)),
                    )
                })?;
            job(&mut cdp).await
        })
        .await;
        let Chromium {
            mut reader, writer, ..
        } = cdp;
        drop(writer);
        let closed = async {
            tokio::io::copy(&mut reader, &mut tokio::io::sink()).await?;
            child.wait().await?;
            Ok::<_, io::Error>(())
        };
        if !matches!(timeout(SHUTDOWN_GRACE, closed).await, Ok(Ok(()))) {
            child.kill().await?;
            timeout(
                SHUTDOWN_GRACE,
                tokio::io::copy(&mut reader, &mut tokio::io::sink()),
            )
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Chromium did not exit"))??;
        }
        profile.close()?;
        result.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Chromium job timed out"))?
    }

    fn launch(executable: &Path, profile: &Path, log: std::fs::File) -> io::Result<(Child, Self)> {
        let (writer, chromium_reader) = StdUnixStream::pair()?;
        let (reader, chromium_writer) = StdUnixStream::pair()?;
        writer.set_nonblocking(true)?;
        reader.set_nonblocking(true)?;
        let cdp = Self {
            reader: BufReader::new(UnixStream::from_std(reader)?),
            writer: UnixStream::from_std(writer)?,
            next_id: 1,
            incoming: Vec::new(),
        };
        let child_read_fd = fcntl_dupfd_cloexec(&chromium_reader, 5)?;
        let child_write_fd = fcntl_dupfd_cloexec(&chromium_writer, 5)?;
        let mut profile_arg = OsString::from("--user-data-dir=");
        profile_arg.push(profile);

        let mut command = Command::new("/usr/bin/unshare");
        command
            .args([
                "--user",
                "--map-current-user",
                "--net",
                "--pid",
                "--fork",
                "--mount-proc",
                "--kill-child",
                "--",
            ])
            .arg(executable)
            .args([
                "--headless",
                "--remote-debugging-pipe",
                "--no-startup-window",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-default-apps",
                "--disable-extensions",
                "--disable-component-extensions-with-background-pages",
                "--disable-features=SpareRendererForSitePerProcess",
                "--no-proxy-server",
                "--disable-dev-shm-usage",
            ])
            .arg(profile_arg)
            .env_clear()
            .env("HOME", profile)
            .env("XDG_RUNTIME_DIR", profile)
            .current_dir(profile)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .kill_on_drop(true);

        // Chromium reads and writes CDP on fds 3 and 4. Keep all other
        // inherited fds closed across exec, including any host network sockets.
        // The source fds are above 4 and this hook only uses async-signal-safe syscalls.
        unsafe {
            command.pre_exec(move || {
                if libc::syscall(
                    libc::SYS_close_range,
                    5_u32,
                    u32::MAX,
                    libc::CLOSE_RANGE_CLOEXEC,
                ) == -1
                    || libc::dup2(child_read_fd.as_raw_fd(), 3) == -1
                    || libc::dup2(child_write_fd.as_raw_fd(), 4) == -1
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }

        Ok((command.spawn()?, cdp))
    }

    /// Send a CDP command to the browser or a flattened target session.
    /// Keep the command alive until it resolves or let the enclosing job time out.
    /// Discards other messages. Use `send` and `receive` when handling events.
    pub async fn command(
        &mut self,
        session: Option<&str>,
        method: &str,
        params: Value,
    ) -> io::Result<Value> {
        let id = self.send(session, method, params).await?;
        loop {
            let response = self.receive().await?;
            if response["id"].as_u64() == Some(id) {
                return Self::result(response);
            }
        }
    }

    pub fn result(mut response: Value) -> io::Result<Value> {
        if let Some(error) = response.get("error") {
            return Err(io::Error::other(error.to_string()));
        }
        Ok(response["result"].take())
    }

    pub async fn send(
        &mut self,
        session: Option<&str>,
        method: &str,
        params: Value,
    ) -> io::Result<u64> {
        let id = self.next_id;
        self.next_id += 1;
        let mut request = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            request["sessionId"] = json!(session);
        }
        let mut frame = serde_json::to_vec(&request)?;
        frame.push(0);
        self.writer.write_all(&frame).await?;
        Ok(id)
    }

    /// Keep partial frames across cancellations when polling CDP alongside HTTP transfers.
    pub async fn receive(&mut self) -> io::Result<Value> {
        (&mut self.reader)
            .take(MAX_FRAME - self.incoming.len() as u64)
            .read_until(0, &mut self.incoming)
            .await?;
        if self.incoming.last() != Some(&0) {
            return Err(if self.incoming.len() as u64 == MAX_FRAME {
                io::Error::new(io::ErrorKind::InvalidData, "CDP frame exceeds limit")
            } else {
                io::Error::new(io::ErrorKind::UnexpectedEof, "Chromium closed the CDP pipe")
            });
        }
        self.incoming.pop();
        let message = serde_json::from_slice(&self.incoming)?;
        self.incoming.clear();
        Ok(message)
    }
}
