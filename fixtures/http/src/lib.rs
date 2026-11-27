// A small HTTP app for the virtual HTTP server's tests: a WASI 0.2 component exporting
// wasi:http/incoming-handler, built twice (build "one", and build "two" with --features two) so a replace
// has something to swap in. Every response carries `x-build` and says which build answered.
//   GET  /                 a page whose script asks /echo and /stream through its preview's fetch bridge
//   ANY  /echo             the method, the path and the request's body, back
//   GET  /stream?n=N&ms=M  N lines (default 5), one at a time, waiting M ms between them (default 0; waiting
//                          needs a host that can suspend the component)
//   anything else          404
use std::io::Write as _;
use wasip2::http::types::{
    Fields, IncomingBody, IncomingRequest, Method, OutgoingBody, OutgoingResponse, ResponseOutparam,
};
use wasip2::io::streams::StreamError;

#[cfg(not(feature = "two"))]
const BUILD: &str = "one";
#[cfg(feature = "two")]
const BUILD: &str = "two";

const PAGE: &str = r#"<!doctype html>
<html><head><meta charset="utf-8"><title>HTTP app</title></head>
<body>
<h1>hello from build <span id="build">BUILD</span></h1>
<p>echo: <span id="echo">waiting</span></p>
<p>stream: <span id="stream">waiting</span></p>
<script>
  fetch("echo", { method: "POST", body: "ping" }).then((r) => r.text()).then((t) => { document.getElementById("echo").textContent = t; });
  fetch("stream?n=3").then((r) => r.text()).then((t) => { document.getElementById("stream").textContent = t.trim().split("\n").length + " lines"; });
</script>
</body></html>
"#;

wasip2::http::proxy::export!(App);

struct App;

fn respond(out: ResponseOutparam, status: u16, kind: &str) -> OutgoingBody {
    let headers = Fields::from_list(&[
        ("content-type".to_string(), kind.as_bytes().to_vec()),
        ("x-build".to_string(), BUILD.as_bytes().to_vec()),
    ])
    .unwrap();
    let response = OutgoingResponse::new(headers);
    response.set_status_code(status).unwrap();
    let body = response.body().unwrap();
    ResponseOutparam::set(out, Ok(response));
    body
}

fn send(body: OutgoingBody, chunks: &[&[u8]]) {
    {
        let mut stream = body.write().unwrap();
        for chunk in chunks {
            stream.write_all(chunk).unwrap();
            stream.flush().unwrap();
        }
    }
    OutgoingBody::finish(body, None).unwrap();
}

fn read_all(request: &IncomingRequest) -> Vec<u8> {
    let mut all = Vec::new();
    let body = request.consume().unwrap();
    {
        let stream = body.stream().unwrap();
        loop {
            match stream.blocking_read(65536) {
                Ok(bytes) => all.extend_from_slice(&bytes),
                Err(StreamError::Closed) => break,
                Err(StreamError::LastOperationFailed(_)) => break,
            }
        }
    }
    IncomingBody::finish(body);
    all
}

fn query(path: &str, name: &str, default: u64) -> u64 {
    path.split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("")
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == name)
        .and_then(|(_, value)| value.parse().ok())
        .unwrap_or(default)
}

impl wasip2::exports::http::incoming_handler::Guest for App {
    fn handle(request: IncomingRequest, out: ResponseOutparam) {
        let full = request.path_with_query().unwrap_or_else(|| "/".to_string());
        let path = full.split('?').next().unwrap_or("/").to_string();
        let method = match request.method() {
            Method::Get => "GET".to_string(),
            Method::Post => "POST".to_string(),
            Method::Put => "PUT".to_string(),
            Method::Delete => "DELETE".to_string(),
            Method::Head => "HEAD".to_string(),
            Method::Options => "OPTIONS".to_string(),
            Method::Patch => "PATCH".to_string(),
            Method::Connect => "CONNECT".to_string(),
            Method::Trace => "TRACE".to_string(),
            Method::Other(other) => other,
        };
        match path.as_str() {
            "/" => {
                let page = PAGE.replace("BUILD", BUILD);
                send(respond(out, 200, "text/html; charset=utf-8"), &[page.as_bytes()]);
            }
            "/echo" => {
                let body = read_all(&request);
                let head = format!("{method} {full} build {BUILD}\n");
                send(respond(out, 200, "text/plain; charset=utf-8"), &[head.as_bytes(), &body]);
            }
            "/stream" => {
                let n = query(&full, "n", 5);
                let ms = query(&full, "ms", 0);
                let body = respond(out, 200, "text/plain; charset=utf-8");
                {
                    let mut stream = body.write().unwrap();
                    for i in 1..=n {
                        if ms > 0 && i > 1 {
                            std::thread::sleep(std::time::Duration::from_millis(ms));
                        }
                        stream.write_all(format!("build {BUILD} line {i} of {n}\n").as_bytes()).unwrap();
                        stream.flush().unwrap();
                    }
                }
                OutgoingBody::finish(body, None).unwrap();
            }
            _ => {
                let text = format!("no route {path} in build {BUILD}\n");
                send(respond(out, 404, "text/plain; charset=utf-8"), &[text.as_bytes()]);
            }
        }
    }
}
