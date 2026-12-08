const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createDashboardAssets } = require("../lib/dashboard-assets");

function serve(acceptEncoding) {
  const assets = createDashboardAssets({
    fs: { readFileSync: () => Buffer.from("dashboard asset") },
    zlib: { gzipSync: () => Buffer.from("gzipped") },
    json: () => {},
  });
  const response = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
  assets.serveDashboardAsset(
    { headers: { "accept-encoding": acceptEncoding } },
    response,
    "/dashboard.js",
  );
  return response;
}

test("does not gzip dashboard assets when the client disables gzip", () => {
  const response = serve("gzip;q=0");
  assert.equal(response.status, 200);
  assert.equal(response.headers["Content-Encoding"], undefined);
  assert.equal(response.body.toString(), "dashboard asset");
});

test("gzip-compresses dashboard assets when accepted", () => {
  const response = serve("gzip;q=0.5");
  assert.equal(response.headers["Content-Encoding"], "gzip");
  assert.equal(response.body.toString(), "gzipped");
});

test("gzip-compresses dashboard assets for legacy x-gzip clients", () => {
  const response = serve("x-gzip");
  assert.equal(response.headers["Content-Encoding"], "gzip");
  assert.equal(response.body.toString(), "gzipped");
});

test("applies RFC Accept-Encoding wildcards and explicit-over-wildcard preferences", () => {
  for (const acceptEncoding of ["*;q=1", "*;Q=0.5", "br, *;q=1", "gzip;q=0.5, *;q=0", "x-gzip;q=1", " GZIP ; q=0.5 "]) {
    assert.equal(serve(acceptEncoding).headers["Content-Encoding"], "gzip", acceptEncoding);
  }
  for (const acceptEncoding of ["*;q=0", "*;q=0, gzip;q=0", "gzip;q=0, *;q=1", "x-gzip;q=0", "gzip;q=0.000", "gzip;q=invalid", "gzip;q=1.1", "gzip;q=0.1234", "identity"]) {
    assert.equal(serve(acceptEncoding).headers["Content-Encoding"], undefined, acceptEncoding);
  }
});

test("explicit gzip preferences override wildcard and invalid quality values", () => {
  assert.equal(serve("*;q=0, gzip;q=0.5").headers["Content-Encoding"], "gzip");
  assert.equal(serve("*;q=1, gzip;q=0").headers["Content-Encoding"], undefined);
  assert.equal(serve("*;q=1, x-gzip;q=0").headers["Content-Encoding"], undefined);
});
