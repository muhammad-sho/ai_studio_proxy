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
    let explicitGzip = null;
    let explicitXGzip = null;
    let wildcard = null;
    const header = String((request.headers || {})["accept-encoding"] || "");
    for (const part of header.split(",")) {
      const [coding, ...params] = part.trim().toLowerCase().split(";");
      const name = coding.trim();
      let quality = 1;
      for (const parameter of params.map((param) => param.trim())) {
        const separator = parameter.indexOf("=");
        const name = (separator === -1 ? parameter : parameter.slice(0, separator)).trim();
        if (name !== "q") continue;
        if (separator === -1) { quality = 0; break; }
        const value = parameter.slice(separator + 1).trim();
        const validQuality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value);
        quality = validQuality ? Number(value) : 0;
        break;
      }
      if (name === "gzip") explicitGzip = quality;
      else if (name === "x-gzip") explicitXGzip = quality;
      else if (name === "*") wildcard = quality;
    }
    if (explicitGzip !== null) return explicitGzip > 0;
    if (explicitXGzip !== null) return explicitXGzip > 0;
    return wildcard === null ? false : wildcard > 0;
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
