import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { crossSiteFormResponse, isCrossSiteFormSubmission } from "./csrf";

const origin = "https://mail.example.com";

function post(path: string, headers: Record<string, string>) {
  return {
    request: new Request(origin + path, {
      method: "POST",
      headers,
      body: "a=b",
    }),
    url: new URL(origin + path),
  };
}

describe("cross-site form check", () => {
  test("lets an MCP client exchange a code without an Origin header", () => {
    const { request, url } = post("/oauth/token", {
      "content-type": "application/x-www-form-urlencoded",
    });
    assert.equal(isCrossSiteFormSubmission(request, url), false);
  });

  test("lets an MCP client exchange a code from another origin", () => {
    const { request, url } = post("/oauth/token", {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://claude.ai",
    });
    assert.equal(isCrossSiteFormSubmission(request, url), false);
  });

  test("lets an MCP client revoke a token", () => {
    const { request, url } = post("/oauth/revoke", {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    });
    assert.equal(isCrossSiteFormSubmission(request, url), false);
  });

  test("still refuses a cross-site form post to the consent page", () => {
    const { request, url } = post("/oauth/authorize", {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://evil.example",
    });
    assert.equal(isCrossSiteFormSubmission(request, url), true);
  });

  test("still refuses a form post without an Origin to app routes", () => {
    const { request, url } = post("/settings", {
      "content-type": "multipart/form-data; boundary=x",
    });
    assert.equal(isCrossSiteFormSubmission(request, url), true);
  });

  test("allows same-origin form posts and JSON requests", () => {
    const same = post("/settings", {
      "content-type": "application/x-www-form-urlencoded",
      origin,
    });
    assert.equal(isCrossSiteFormSubmission(same.request, same.url), false);
    const json = post("/api/mail", {
      "content-type": "application/json",
      origin: "https://evil.example",
    });
    assert.equal(isCrossSiteFormSubmission(json.request, json.url), false);
  });

  test("answers like SvelteKit did", async () => {
    const { request } = post("/settings", {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    });
    const response = crossSiteFormResponse(request);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      message: "Cross-site POST form submissions are forbidden",
    });
  });
});
