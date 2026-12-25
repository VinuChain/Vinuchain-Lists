function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The scheme and host of an RPC URL, for logs: the rest can hold a key. */
function rpcOrigin(url) {
  const origin = parse(url)?.origin;
  // A URL without a scheme, such as localhost:8545, parses with the origin 'null'.
  return !origin || origin === 'null' ? '<invalid RPC URL>' : origin;
}

/**
 * `text` with every copy of the RPC URL, as given or as a URL parser writes it, cut to its origin.
 * Long parts of the URL are hidden on their own too: an error page can repeat the request path.
 */
function hideRpcUrl(text, url) {
  const given = url.trim();
  const parsed = parse(given);
  const origin = rpcOrigin(given);
  const hidden = [given, parsed?.href ?? '']
    .map(form => form.replace(/\/+$/, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((result, form) => result.replaceAll(form, origin), text);
  const parts = parsed ? [parsed.username, parsed.password, ...(parsed.pathname + parsed.search).split(/[/?&=]/)] : [];
  return parts.filter(part => part.length >= 16).reduce((result, part) => result.replaceAll(part, '[hidden]'), hidden);
}

/** Hides the RPC URL in an error's message, and in its stack, which repeats the message. */
function hideRpcUrlInError(error, url) {
  for (const field of ['message', 'stack']) {
    if (typeof error?.[field] === 'string') error[field] = hideRpcUrl(error[field], url);
  }
}

module.exports = { rpcOrigin, hideRpcUrl, hideRpcUrlInError };
