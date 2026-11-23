/**
 * Request headers for every CBorg call (chat and embeddings).
 *
 * In production CBORG_BASE_URL points at a named Cloudflare Tunnel whose
 * hostname sits behind a Cloudflare Access application with a Service Auth
 * policy. Access rejects any request that lacks a valid service token, so the
 * tunnel is not an open door to CBorg even if its hostname is known. The token
 * is two Worker secrets:
 *   wrangler secret put CF_ACCESS_CLIENT_ID
 *   wrangler secret put CF_ACCESS_CLIENT_SECRET
 * Local dev calls CBorg directly and leaves both unset.
 */
export function cborgHeaders(env) {
  // Refuse rather than quietly drop the token: a request without it would
  // only fail later, at Access, as an opaque 403.
  const missing = accessConfigError(env);
  if (missing) throw new Error(`${missing} is not set. Set both Access service-token secrets, or neither.`);
  const headers = {
    "Content-Type": "application/json",
    // The secret is attached here, on the server only.
    Authorization: `Bearer ${env.CBORG_API_KEY}`,
  };
  if (env.CF_ACCESS_CLIENT_ID) {
    headers["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET;
  }
  return headers;
}

/**
 * One half of the service token without the other is a deploy mistake, and
 * silently sending neither would surface only as opaque 403s from Access.
 * Returns the name of the missing secret, or null if the config is coherent.
 */
export function accessConfigError(env) {
  const id = Boolean(env.CF_ACCESS_CLIENT_ID);
  const secret = Boolean(env.CF_ACCESS_CLIENT_SECRET);
  if (id === secret) return null;
  return id ? "CF_ACCESS_CLIENT_SECRET" : "CF_ACCESS_CLIENT_ID";
}
