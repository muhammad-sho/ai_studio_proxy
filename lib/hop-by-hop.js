function connectionTokens(headers) {
  const tokens = new Set();
  for (const [name, value] of Object.entries(headers || {})) {
    if (name.toLowerCase() !== "connection") continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      for (const token of String(item || "").split(",")) {
        const normalized = token.trim().toLowerCase();
        if (normalized) tokens.add(normalized);
      }
    }
  }
  return tokens;
}

module.exports = { connectionTokens };
