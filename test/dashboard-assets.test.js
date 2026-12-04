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
