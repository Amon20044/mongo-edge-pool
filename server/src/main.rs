//! mep-server: MongoDB Edge Pool's self-hosted runtime (v3 D14, the VPS target).
//!
//! One process, one shared official-driver `Client` (its pool is per server, shared by every Tokio
//! worker thread), and MEP's mechanisms on top, one per resource:
//!   - physical sockets: the driver's `max_pool_size` (fixed for the client; MEP_MAX_POOL_SIZE)
//!   - concurrent operations: a semaphore of permits, never more than the sockets (v3 P1)
//!   - queue time: a call waits for a permit at most min(queueMs, budget); then 503 + Retry-After,
//!     and nothing ran (v3 D7)
//!   - deadlines: reads get maxTimeMS = what is left of the caller's budget (driver CSOT is not used)
//!   - auth: a bearer token and a database allowlist (the full scope model of v3 D11 comes next)
//!
//! Wire: POST /v1/execute with an application/bson body
//!   { v: 1, db, calls: [ { coll, op, args: [ … ] } ], budgetMs?, queueMs? }
//! → application/bson { ok: true, data } | { ok: false, busy, reason, retryAfterMs } | { ok: false, error }
//! GET /v1/stats → JSON counters (permits, waiting, refused, ok, failed, sockets created/closed).
//!
//! Env: MONGODB_URI (required), MEP_LISTEN (127.0.0.1:8787), MEP_MAX_POOL_SIZE (64),
//! MEP_MAX_CONNECTING (8), MEP_QUEUE_MS (200), MEP_TOKEN (unset = no auth; set it on any real host),
//! MEP_DATABASES (comma list, unset = any), MEP_MAX_BODY_BYTES (4 MiB).

use std::{
    sync::{
        atomic::{AtomicI64, AtomicU64, Ordering::Relaxed},
        Arc,
    },
    time::{Duration, Instant},
};

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use bson::{doc, Bson, Document};
use futures::TryStreamExt;
use mongodb::{
    event::{cmap::CmapEvent, EventHandler},
    options::ClientOptions,
    Client,
};
use tokio::sync::Semaphore;

const PROTOCOL_VERSION: i32 = 1;

#[derive(Default)]
struct Counters {
    ok: AtomicU64,
    failed: AtomicU64,
    refused: AtomicU64,
    waiting: AtomicI64,
    in_flight: AtomicI64,
    sockets_created: AtomicU64,
    sockets_closed: AtomicU64,
    checkout_failed: AtomicU64,
}

struct App {
    client: Client,
    permits: Arc<Semaphore>,
    max_permits: usize,
    queue_ms: u64,
    token: Option<String>,
    /// MEP_ADMISSION=0 turns admission off (a bare gateway): for the A/B control only.
    admission: bool,
    databases: Option<Vec<String>>,
    c: Arc<Counters>,
}

fn env_num(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let uri = std::env::var("MONGODB_URI").map_err(|_| anyhow::anyhow!("MONGODB_URI is required"))?;
    let max_pool = env_num("MEP_MAX_POOL_SIZE", 64) as u32;
    let counters = Arc::new(Counters::default());

    let mut opts = ClientOptions::parse(&uri).await?;
    opts.app_name = Some("mep-server".into());
    opts.max_pool_size = Some(max_pool);
    opts.min_pool_size = Some(0);
    opts.max_connecting = Some(env_num("MEP_MAX_CONNECTING", 8) as u32); // 8: a VPS has no Cloudflare 6-connection cap; 2 left cold starts at 99.92% (bench, 2 runs)
    opts.max_idle_time = Some(Duration::from_secs(20));
    let cc = counters.clone();
    opts.cmap_event_handler = Some(EventHandler::callback(move |ev: CmapEvent| match ev {
        CmapEvent::ConnectionCreated(_) => {
            cc.sockets_created.fetch_add(1, Relaxed);
        }
        CmapEvent::ConnectionClosed(_) => {
            cc.sockets_closed.fetch_add(1, Relaxed);
        }
        CmapEvent::ConnectionCheckoutFailed(_) => {
            cc.checkout_failed.fetch_add(1, Relaxed);
        }
        _ => {}
    }));
    let client = Client::with_options(opts)?;

    // Permits never exceed the physical sockets (one operation holds one socket at a time).
    let max_permits = max_pool as usize;
    let app = Arc::new(App {
        client,
        permits: Arc::new(Semaphore::new(max_permits)),
        max_permits,
        queue_ms: env_num("MEP_QUEUE_MS", 200),
        admission: std::env::var("MEP_ADMISSION").map(|v| v != "0").unwrap_or(true),
        token: std::env::var("MEP_TOKEN").ok().filter(|t| !t.is_empty()),
        databases: std::env::var("MEP_DATABASES").ok().map(|s| s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()),
        c: counters,
    });

    let app_admission = app.admission;
    let router = Router::new()
        .route("/v1/execute", post(execute))
        .route("/v1/stats", get(stats))
        .layer(DefaultBodyLimit::max(env_num("MEP_MAX_BODY_BYTES", 4 << 20) as usize))
        .with_state(app);
    let listen = std::env::var("MEP_LISTEN").unwrap_or_else(|_| "127.0.0.1:8787".into());
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    // Networking: HTTP/1.1 and HTTP/2 (h2c here, h2 behind TLS) on one port. HTTP/2 carries many
    // requests as streams over a few connections, so concurrency costs no sockets or handshakes. Its
    // stream limit is set high so that waiting happens only in MEP's admission (bounded by queueMs,
    // refused fast with Retry-After), never invisibly in the transport: with hyper's default limit a
    // client queued streams locally and goodput at 2,500/s fell from ~2,150/s to ~263/s (bench, 3 runs).
    let max_streams = env_num("MEP_H2_MAX_STREAMS", 4096) as u32;
    eprintln!("mep-server listening on {listen}, max_pool_size {max_pool}, h2 max streams {max_streams}, admission {}", if app_admission { "on" } else { "OFF (control)" });
    loop {
        let (stream, _) = listener.accept().await?;
        let _ = stream.set_nodelay(true); // small request/response frames: no Nagle delay
        let svc = hyper_util::service::TowerToHyperService::new(router.clone());
        tokio::spawn(async move {
            let mut builder = hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new());
            builder.http2().max_concurrent_streams(max_streams);
            let _ = builder.serve_connection(hyper_util::rt::TokioIo::new(stream), svc).await;
        });
    }
}

fn bson_reply(status: StatusCode, d: Document, retry_after_ms: Option<u64>) -> Response {
    let mut bytes = Vec::with_capacity(256);
    d.to_writer(&mut bytes).expect("a reply document always serializes");
    let mut res = (status, [(header::CONTENT_TYPE, "application/bson")], bytes).into_response();
    if let Some(ms) = retry_after_ms {
        let secs = ms.div_ceil(1000).max(1).to_string();
        res.headers_mut().insert(header::RETRY_AFTER, secs.parse().expect("digits are a valid header"));
    }
    res
}

fn fail(status: StatusCode, name: &str, message: &str) -> Response {
    bson_reply(status, doc! { "ok": false, "busy": false, "error": { "name": name, "message": message } }, None)
}

async fn execute(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let started = Instant::now();
    if let Some(t) = &app.token {
        let ok = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).is_some_and(|got| constant_time_eq(got.as_bytes(), t.as_bytes()));
        if !ok {
            return fail(StatusCode::UNAUTHORIZED, "MongoEdgeAuthError", "missing or invalid bearer token");
        }
    }
    let req = match Document::from_reader(&mut body.as_ref()) {
        Ok(d) => d,
        Err(e) => return fail(StatusCode::BAD_REQUEST, "MongoEdgeInvalidRequest", &format!("body is not BSON: {e}")),
    };
    if req.get_i32("v").ok() != Some(PROTOCOL_VERSION) {
        return fail(StatusCode::BAD_REQUEST, "MongoEdgeProtocolError", "protocol version must be 1");
    }
    let db = match req.get_str("db") {
        Ok(d) if !d.is_empty() => d.to_string(),
        _ => return fail(StatusCode::BAD_REQUEST, "MongoEdgeInvalidRequest", "db required"),
    };
    if let Some(list) = &app.databases {
        if !list.iter().any(|x| x == &db) {
            return fail(StatusCode::FORBIDDEN, "MongoEdgeForbidden", "database not allowed for this server");
        }
    }
    let calls = match req.get_array("calls") {
        Ok(c) if !c.is_empty() => c.clone(),
        _ => return fail(StatusCode::BAD_REQUEST, "MongoEdgeInvalidRequest", "no operations"),
    };
    let budget = Duration::from_millis(req.get_i64("budgetMs").ok().map(|x| x as u64).or(req.get_i32("budgetMs").ok().map(|x| x as u64)).unwrap_or(10_000));
    let queue = Duration::from_millis(req.get_i64("queueMs").ok().map(|x| x as u64).or(req.get_i32("queueMs").ok().map(|x| x as u64)).unwrap_or(app.queue_ms)).min(budget);
    // Validate every call before admission: an invalid request never takes a permit or a socket.
    let mut parsed = Vec::with_capacity(calls.len());
    for c in &calls {
        match parse_call(c) {
            Ok(p) => parsed.push(p),
            Err(m) => return fail(StatusCode::BAD_REQUEST, "MongoEdgeInvalidRequest", &m),
        }
    }

    // Admission: one permit per call in flight, waiting at most `queue`. Refused = nothing ran.
    let _permit = if !app.admission {
        None // control: no permits, no queue bound; the driver's own pool wait is all there is
    } else {
    app.c.waiting.fetch_add(1, Relaxed);
    let permit = tokio::time::timeout(queue, app.permits.clone().acquire_owned()).await;
    app.c.waiting.fetch_sub(1, Relaxed);
    match permit {
        Ok(Ok(p)) => Some(p),
        _ => {
            app.c.refused.fetch_add(1, Relaxed);
            let waiting = app.c.waiting.load(Relaxed).max(0) as u64;
            return bson_reply(StatusCode::SERVICE_UNAVAILABLE, doc! { "ok": false, "busy": true, "reason": "wait timeout", "retryAfterMs": (100 + waiting * 2).min(5000) as i64 }, Some((100 + waiting * 2).min(5000)));
        }
    }
    };
    app.c.in_flight.fetch_add(1, Relaxed);
    let mut results = Vec::with_capacity(parsed.len());
    let mut outcome: Result<(), mongodb::error::Error> = Ok(());
    for p in parsed {
        let left = budget.saturating_sub(started.elapsed());
        if left.is_zero() {
            app.c.in_flight.fetch_sub(1, Relaxed);
            app.c.refused.fetch_add(1, Relaxed);
            return bson_reply(StatusCode::SERVICE_UNAVAILABLE, doc! { "ok": false, "busy": true, "reason": "deadline passed", "retryAfterMs": 100_i64 }, Some(100));
        }
        match run_call(&app.client, &db, p, left).await {
            Ok(v) => results.push(v),
            Err(e) => {
                outcome = Err(e);
                break;
            }
        }
    }
    app.c.in_flight.fetch_sub(1, Relaxed);
    match outcome {
        Ok(()) => {
            app.c.ok.fetch_add(1, Relaxed);
            let data = if results.len() == 1 { results.pop().unwrap_or(Bson::Null) } else { Bson::Array(results) };
            bson_reply(StatusCode::OK, doc! { "ok": true, "data": data }, None)
        }
        Err(e) => {
            app.c.failed.fetch_add(1, Relaxed);
            let code = match e.kind.as_ref() {
                mongodb::error::ErrorKind::Command(c) => c.code,
                mongodb::error::ErrorKind::Write(mongodb::error::WriteFailure::WriteError(w)) => w.code,
                _ => 0,
            };
            bson_reply(StatusCode::OK, doc! { "ok": false, "busy": false, "error": { "name": "MongoServerError", "message": e.to_string(), "code": code, "errorLabels": e.labels().iter().cloned().collect::<Vec<_>>() } }, None)
        }
    }
}

struct Call {
    coll: String,
    op: String,
    args: Vec<Bson>,
}

fn parse_call(c: &Bson) -> Result<Call, String> {
    let d = c.as_document().ok_or("each call must be a document")?;
    let coll = d.get_str("coll").map_err(|_| "collection name required")?.to_string();
    let op = d.get_str("op").map_err(|_| "operation name required")?.to_string();
    if !matches!(op.as_str(), "findOne" | "find" | "insertOne" | "updateOne" | "deleteOne" | "countDocuments" | "aggregate") {
        return Err(format!("{op} is not supported by mep-server yet"));
    }
    let args = d.get_array("args").map(|a| a.clone()).unwrap_or_default();
    Ok(Call { coll, op, args })
}

fn arg_doc(args: &[Bson], i: usize) -> Document {
    args.get(i).and_then(|b| b.as_document()).cloned().unwrap_or_default()
}

async fn run_call(client: &Client, db: &str, c: Call, left: Duration) -> Result<Bson, mongodb::error::Error> {
    let coll = client.database(db).collection::<Document>(&c.coll);
    let opt = arg_doc(&c.args, 1);
    Ok(match c.op.as_str() {
        "findOne" => {
            let mut q = coll.find_one(arg_doc(&c.args, 0)).max_time(left);
            if let Ok(p) = opt.get_document("projection") {
                q = q.projection(p.clone());
            }
            q.await?.map(Bson::Document).unwrap_or(Bson::Null)
        }
        "find" => {
            let mut q = coll.find(arg_doc(&c.args, 0)).max_time(left);
            if let Ok(s) = opt.get_document("sort") {
                q = q.sort(s.clone());
            }
            if let Ok(p) = opt.get_document("projection") {
                q = q.projection(p.clone());
            }
            let limit = opt.get_i64("limit").ok().or(opt.get_i32("limit").ok().map(i64::from)).unwrap_or(100).clamp(1, 10_000);
            let skip = opt.get_i64("skip").ok().or(opt.get_i32("skip").ok().map(i64::from)).unwrap_or(0).max(0) as u64;
            let docs: Vec<Document> = q.limit(limit).skip(skip).await?.try_collect().await?;
            Bson::Array(docs.into_iter().map(Bson::Document).collect())
        }
        "countDocuments" => Bson::Int64(coll.count_documents(arg_doc(&c.args, 0)).max_time(left).await? as i64),
        "aggregate" => {
            let pipeline: Vec<Document> = c.args.first().and_then(|b| b.as_array()).map(|a| a.iter().filter_map(|x| x.as_document().cloned()).collect()).unwrap_or_default();
            let docs: Vec<Document> = coll.aggregate(pipeline).max_time(left).await?.try_collect().await?;
            Bson::Array(docs.into_iter().map(Bson::Document).collect())
        }
        // Writes run at most once: no retry here beyond the driver's own retryable-write rules.
        "insertOne" => {
            let r = coll.insert_one(arg_doc(&c.args, 0)).await?;
            Bson::Document(doc! { "acknowledged": true, "insertedId": r.inserted_id })
        }
        "updateOne" => {
            let r = coll.update_one(arg_doc(&c.args, 0), arg_doc(&c.args, 1)).await?;
            Bson::Document(doc! { "acknowledged": true, "matchedCount": r.matched_count as i64, "modifiedCount": r.modified_count as i64, "upsertedId": r.upserted_id.unwrap_or(Bson::Null) })
        }
        "deleteOne" => {
            let r = coll.delete_one(arg_doc(&c.args, 0)).await?;
            Bson::Document(doc! { "acknowledged": true, "deletedCount": r.deleted_count as i64 })
        }
        _ => unreachable!("validated in parse_call"),
    })
}

async fn stats(State(app): State<Arc<App>>) -> impl IntoResponse {
    let c = &app.c;
    Json(serde_json_like(&[
        ("maxPermits", app.max_permits as i64),
        ("availablePermits", app.permits.available_permits() as i64),
        ("inFlight", c.in_flight.load(Relaxed)),
        ("waiting", c.waiting.load(Relaxed)),
        ("ok", c.ok.load(Relaxed) as i64),
        ("failed", c.failed.load(Relaxed) as i64),
        ("refused", c.refused.load(Relaxed) as i64),
        ("socketsCreated", c.sockets_created.load(Relaxed) as i64),
        ("socketsClosed", c.sockets_closed.load(Relaxed) as i64),
        ("checkoutFailed", c.checkout_failed.load(Relaxed) as i64),
    ]))
}

fn serde_json_like(pairs: &[(&str, i64)]) -> std::collections::BTreeMap<String, i64> {
    pairs.iter().map(|(k, v)| (k.to_string(), *v)).collect()
}

/// Compares secrets without leaking where they differ through timing. O(n).
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
