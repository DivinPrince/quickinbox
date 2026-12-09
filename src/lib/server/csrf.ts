/**
 * SvelteKit's built-in CSRF check refuses every form-encoded POST whose Origin
 * is not this site's, including requests with no Origin at all. OAuth token
 * and revocation requests come server to server from MCP clients such as
 * Claude, form-encoded and without an Origin, so the built-in check rejected
 * every token exchange with 403. svelte.config.js turns it off and this applies
 * the same rule everywhere except those OAuth endpoints, which authenticate
 * the client inside the route.
 */
const OAUTH_FORM_ENDPOINTS = ["/oauth/token", "/oauth/revoke"];

const FORM_CONTENT_TYPES = [
  "application/x-www-form-urlencoded",
  "multipart/form-data",
  "text/plain",
];

const UNSAFE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

function isFormContentType(request: Request): boolean {
  const type =
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      .trim()
      .toLowerCase() ?? "";
  return FORM_CONTENT_TYPES.includes(type);
}

export function isCrossSiteFormSubmission(request: Request, url: URL): boolean {
  if (!UNSAFE_METHODS.includes(request.method) || !isFormContentType(request))
    return false;
  if (OAUTH_FORM_ENDPOINTS.includes(url.pathname)) return false;
  return request.headers.get("origin") !== url.origin;
}

export function crossSiteFormResponse(request: Request): Response {
  const message = `Cross-site ${request.method} form submissions are forbidden`;
  if (request.headers.get("accept") === "application/json") {
    return new Response(JSON.stringify({ message }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(message, {
    status: 403,
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
  });
}
