use std::{future::Future, time::Duration};

use futures_util::{StreamExt, stream::FuturesUnordered};
use rusqlite::Connection;
use tokio::{
    runtime::Handle,
    sync::oneshot,
    time::{Instant, sleep_until},
};

const ERROR_RETRY: Duration = Duration::from_secs(1);

pub fn run<Fetch, ClaimError, FinishError>(
    mut conn: Connection,
    concurrency: usize,
    mut stop: oneshot::Receiver<()>,
    idle_delay: Duration,
    error_message: &str,
    mut claim: impl FnMut(&mut Connection, usize) -> Result<Option<Fetch>, ClaimError>,
    mut finish: impl FnMut(&mut Connection, Fetch::Output) -> Result<(), FinishError>,
) where
    Fetch: Future + Send + 'static,
    Fetch::Output: Send + 'static,
{
    Handle::current().block_on(async {
        let mut in_flight = FuturesUnordered::new();
        let mut occupied = vec![false; concurrency];
        let mut claim_at = Instant::now();
        let mut stopping = false;
        while !stopping || !in_flight.is_empty() {
            let next_slot = occupied.iter().position(|busy| !busy);
            tokio::select! {
                biased;
                _ = &mut stop, if !stopping => stopping = true,
                Some((slot, result)) = in_flight.next(), if !in_flight.is_empty() => {
                    occupied[slot] = false;
                    let failed = match result {
                        Ok(result) => finish(&mut conn, result).is_err(),
                        Err(_) => true,
                    };
                    if failed {
                        eprintln!("{error_message}");
                        claim_at = Instant::now() + ERROR_RETRY;
                    }
                }
                _ = async {
                    if claim_at > Instant::now() {
                        sleep_until(claim_at).await;
                    }
                }, if !stopping && next_slot.is_some() => {
                    let slot = next_slot.expect("claim requires a free slot");
                    match claim(&mut conn, slot) {
                        Ok(Some(fetch)) => {
                            occupied[slot] = true;
                            let task = tokio::spawn(fetch);
                            in_flight.push(async move { (slot, task.await) });
                        }
                        Ok(None) => claim_at = Instant::now() + idle_delay,
                        Err(_) => {
                            eprintln!("{error_message}");
                            claim_at = Instant::now() + ERROR_RETRY;
                        }
                    }
                }
            }
        }
    });
}
