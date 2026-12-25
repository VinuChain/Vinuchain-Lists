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

/** Each secret replaced in `text`, longest first, in any case: ethers prints some URLs in lowercase. */
function hideAll(text, secrets, shown) {
  return secrets
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((result, secret) => result.replace(new RegExp(secret.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'gi'), () => shown), text);
}

function decoded(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * `text` with every copy of the RPC URL, as given or as a URL parser writes it, cut to its origin.
 * Long parts of the URL are hidden on their own too, also decoded: an error page can repeat the request path.
 */
function hideRpcUrl(text, url) {
  const given = url.trim();
  const parsed = parse(given);
  const forms = [given, parsed?.href ?? ''].map(form => form.replace(/\/+$/, ''));
  const rest = parsed ? `${parsed.username}/${parsed.password}/${parsed.pathname}${parsed.search}` : given;
  const long = rest.split(/[/?&=@]/).flatMap(part => [part, decoded(part)]).filter(part => part.length >= 16);
  return hideAll(hideAll(text, forms, rpcOrigin(given)), long, '[hidden]');
}

/** Hides the RPC URL in an error's message, and in its stack, which repeats the message. */
function hideRpcUrlInError(error, url) {
  for (const field of ['message', 'stack']) {
    if (typeof error?.[field] === 'string') error[field] = hideRpcUrl(error[field], url);
  }
}

module.exports = { rpcOrigin, hideRpcUrl, hideRpcUrlInError };
