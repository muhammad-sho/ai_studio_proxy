const crypto = require("node:crypto");

function createDashboardAssets({ fs, zlib, json }) {
  const accessPageCache = new Map();
  const dashboardAssetCache = new Map();

  function accessPage(name) {
    if (!accessPageCache.has(name)) accessPageCache.set(name, fs.readFileSync(`dashboard/pages/${name}`, "utf8"));
    return accessPageCache.get(name);
  }

  function loadDashboardAsset(file) {
    let entry = dashboardAssetCache.get(file);
    if (!entry) {
      const buffer = fs.readFileSync(`dashboard/${file}`);
      entry = {
        buffer,
        gzip: zlib.gzipSync(buffer),
        etag: `W/"${crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16)}"`,
        mime: file.endsWith(".css") ? "text/css; charset=utf-8" : (file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8"),
      };
      dashboardAssetCache.set(file, entry);
    }
    return entry;
  }

  function acceptsGzip(request) {
    for (const part of String((request.headers || {})["accept-encoding"] || "").split(",")) {
      const [coding, ...params] = part.trim().toLowerCase().split(";");
      const name = coding.trim();
      if (name !== "gzip" && name !== "x-gzip") continue;
      const q = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
      return q ? Number(q.slice(2)) > 0 : true;
    }
    return false;
  }

  function writeAsset(response, entry, request) {
    const headers = {
      "Content-Type": entry.mime,
      "Cache-Control": "private, max-age=0, must-revalidate",
      ETag: entry.etag,
      Vary: "Accept-Encoding",
    };
    if ((request.headers["if-none-match"] || "").split(",").map((value) => value.trim()).includes(entry.etag)) {
      response.writeHead(304, headers);
      return response.end();
    }
    if (acceptsGzip(request)) {
      response.writeHead(200, { ...headers, "Content-Encoding": "gzip" });
      return response.end(entry.gzip);
    }
    response.writeHead(200, headers);
    return response.end(entry.buffer);
  }

  function sendDashboard(request, response) {
    return writeAsset(response, loadDashboardAsset("index.html"), request);
  }

  function serveDashboardAsset(request, response, assetPath) {
    let file;
    if (assetPath === "/dashboard.css" || assetPath === "/dashboard.js") {
      file = assetPath.slice(1);
    } else if (assetPath.startsWith("/panels/")) {
      const match = /^\/panels\/(overview|gemini-keys|client-keys|request-logs|statistics)\.(html|js)$/.exec(assetPath);
      if (!match) return json(response, 404, { error: "Not found" });
      file = `panels/${match[1]}.${match[2]}`;
      if (!fs.existsSync(`dashboard/${file}`)) return json(response, 404, { error: "Not found" });
    } else {
      return json(response, 404, { error: "Not found" });
    }
    return writeAsset(response, loadDashboardAsset(file), request);
  }

  return { accessPage, sendDashboard, serveDashboardAsset };
}

module.exports = { createDashboardAssets };
