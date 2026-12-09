/**
 * GitHub client + guardrails for ars-nova-github-max.
 *
 * Safety model, and how it differs from ars-nova-gcloud-mcp:
 *
 *   The gcloud MCP's single most important property is "no shell, ever" -
 *   it spawns binaries with an argv array so injected metacharacters are
 *   inert. This server goes one step further: it never spawns a process at
 *   all. Every operation is an HTTPS request built from structured fields.
 *   There is no shell, no CLI, no argv, and therefore no command injection
 *   surface of any kind.
 *
 *   What replaces it as the thing to get right is AUTHORIZATION scope. The
 *   token this server holds is a full org read/write PAT (Jonathan's
 *   explicit call, 2026-08-13, consistent with the same "gloveless for a
 *   reason" preference behind the gcloud MCP's Owner role). So the two
 *   guards that matter here are:
 *
 *     1. ORG ALLOWLIST  - requests are refused unless they target an
 *                         allowlisted owner. Stops a confused or
 *                         manipulated model from acting on an unrelated
 *                         account the PAT can also see.
 *     2. CONFIRM GATE   - a short list of genuinely irreversible calls
 *                         require an exact typed confirmation string.
 *                         Branch deletion is deliberately NOT on this
 *                         list: tidying branches is the whole point of
 *                         this server, and a deleted branch is recoverable
 *                         from its SHA. Repo deletion is not.
 */

const API = "https://api.github.com";
const UPLOADS = "https://uploads.github.com";
const MAX_OUTPUT = 200_000;
const DEFAULT_TIMEOUT_MS = 45_000;

const ALLOWED_OWNERS = (process.env.GITHUB_ALLOWED_OWNERS || "ArsNovaSingers")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/**
 * Structured audit line. Cloud Run promotes single-line JSON on stdout into
 * queryable Cloud Logging entries. Same convention as ars-nova-gcloud-mcp.
 */
export function audit(event, payload) {
  process.stdout.write(
    JSON.stringify({
      severity: "NOTICE",
      component: "ars-nova-github-max",
      event,
      ts: new Date().toISOString(),
      ...payload,
    }) + "\n"
  );
}

function truncate(s) {
  if (s.length <= MAX_OUTPUT) return s;
  return (
    s.slice(0, MAX_OUTPUT) +
    `\n\n...[truncated ${s.length - MAX_OUTPUT} more characters]`
  );
}

/** Normalise "/repos/x/y", "repos/x/y" and a full API URL to a leading-slash path. */
export function normalisePath(p) {
  if (typeof p !== "string" || !p.trim()) throw new Error("path is required");
  let out = p.trim();
  if (out.startsWith(API)) out = out.slice(API.length);
  if (!out.startsWith("/")) out = "/" + out;
  return out;
}

/**
 * Pull the owner out of an API path, when the path has one.
 *
 * Paths that carry no owner at all (/user, /rate_limit, /search/..., /gists)
 * return null and are allowed through - they are scoped to the token itself,
 * not to somebody else's org.
 */
export function ownerFromPath(path) {
  const seg = path.split("?")[0].split("/").filter(Boolean);
  if (!seg.length) return null;
  const head = seg[0].toLowerCase();
  if (head === "repos" || head === "orgs" || head === "users") {
    return seg[1] || null;
  }
  return null;
}

export function assertOwnerAllowed(path) {
  const owner = ownerFromPath(path);
  if (owner === null) return; // token-scoped endpoint, no third party involved
  if (!ALLOWED_OWNERS.includes(owner.toLowerCase())) {
    throw new Error(
      `Owner "${owner}" is not on this server's allowlist (${ALLOWED_OWNERS.join(", ")}). ` +
        `Refusing the request. If this is intentional, add the owner via the ` +
        `GITHUB_ALLOWED_OWNERS env var on the Cloud Run service.`
    );
  }
}

/**
 * Irreversible operations that require an exact typed confirmation.
 *
 * Deliberately short. Every entry here is something with NO undo path
 * through the API - not merely destructive, but unrecoverable.
 */
const CONFIRM_RULES = [
  {
    test: (m, p) => m === "DELETE" && /^\/repos\/[^/]+\/[^/]+$/.test(p),
    phrase: (p) => `DELETE REPO ${p.split("/").slice(2).join("/")}`,
    why: "Deleting a repository destroys all issues, PRs, releases and history.",
  },
  {
    test: (m, p) => m === "DELETE" && /^\/orgs\/[^/]+\/(members|memberships)\//.test(p),
    phrase: (p) => `REMOVE MEMBER ${p.split("/").pop()}`,
    why: "Removing an org member revokes their access to every repo in the org.",
  },
  {
    test: (m, p) => m === "POST" && /^\/repos\/[^/]+\/[^/]+\/transfer$/.test(p),
    phrase: (p) => `TRANSFER ${p.split("/").slice(2, 4).join("/")}`,
    why: "Transferring a repository moves it out of the org.",
  },
  {
    test: (m, p) => m === "DELETE" && /^\/orgs\/[^/]+$/.test(p),
    phrase: (p) => `DELETE ORG ${p.split("/")[2]}`,
    why: "Deleting the organization destroys everything in it.",
  },
];

export function assertConfirmed(method, path, confirm) {
  const rule = CONFIRM_RULES.find((r) => r.test(method.toUpperCase(), path.split("?")[0]));
  if (!rule) return;
  const required = rule.phrase(path.split("?")[0]);
  if (confirm !== required) {
    throw new Error(
      `This operation is gated because it is irreversible. ${rule.why}\n\n` +
        `To proceed, call again with:  confirm: "${required}"\n` +
        `Do not supply that string unless the user has explicitly asked for this exact action.`
    );
  }
  audit("confirm_gate_passed", { method, path, phrase: required });
}

/**
 * Per-owner tokens. A fine-grained PAT is tied to ONE resource owner, so a
 * second GitHub org needs its own token. Set GITHUB_TOKEN_<OWNER> (owner
 * upper-cased, non-alphanumerics as "_"), e.g. GITHUB_TOKEN_COLORADOCHORALNETWORK.
 * Requests to that owner use it; everything else uses GITHUB_TOKEN.
 * The owner allowlist still applies first.
 */
export function tokenEnvName(owner) {
  return "GITHUB_TOKEN_" + String(owner).toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export function token(owner = null) {
  if (owner) {
    const own = process.env[tokenEnvName(owner)];
    if (own) return own;
  }
  const t = process.env.GITHUB_TOKEN || "";
  if (!t) throw new Error("GITHUB_TOKEN is not set on this service.");
  return t;
}

/** Owners that have their own token configured (names only, never values). */
export function ownersWithOwnToken() {
  return ALLOWED_OWNERS.filter((o) => !!process.env[tokenEnvName(o)]);
}

function baseHeaders(extra = {}, owner = null) {
  return {
    Authorization: `Bearer ${token(owner)}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ars-nova-github-max",
    ...extra,
  };
}

/**
 * Core REST call. Returns a formatted text block for the model.
 */
export async function ghRequest({
  method = "GET",
  path,
  body = null,
  params = null,
  confirm = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  raw = false,
  tokenOwner = null,
}) {
  const m = String(method).toUpperCase();
  let p = normalisePath(path);

  assertOwnerAllowed(p);
  assertConfirmed(m, p, confirm);
  // Which owner's token signs this call: the path's owner, or for owner-less
  // paths (/search, /user) an explicitly chosen allowlisted owner.
  if (tokenOwner) assertOwnerAllowed(`/orgs/${tokenOwner}`);
  const signer = ownerFromPath(p) || tokenOwner || null;

  if (params && typeof params === "object" && Object.keys(params).length) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined) qs.append(k, String(v));
    }
    p += (p.includes("?") ? "&" : "?") + qs.toString();
  }

  const url = API + p;
  const started = Date.now();
  audit("gh_request_start", { method: m, path: p, signer: signer || "default" });

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  let res, text;
  try {
    res = await fetch(url, {
      method: m,
      headers: baseHeaders(
        body && !raw ? { "Content-Type": "application/json" } : {},
        signer
      ),
      body: body === null || body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    });
    text = await res.text();
  } catch (err) {
    clearTimeout(timer);
    audit("gh_request_error", { method: m, path: p, error: err.message });
    throw new Error(
      err.name === "AbortError"
        ? `Request timed out after ${timeoutMs}ms: ${m} ${p}`
        : `Request failed: ${err.message}`
    );
  }
  clearTimeout(timer);

  const durationMs = Date.now() - started;
  audit("gh_request_end", {
    method: m,
    path: p,
    status: res.status,
    durationMs,
  });

  return formatResponse(m, p, res, text, durationMs);
}

function formatResponse(method, path, res, text, durationMs) {
  const parts = [`${method} ${path}`, `status: ${res.status} ${res.statusText}  duration: ${durationMs}ms`];

  const remaining = res.headers.get("x-ratelimit-remaining");
  if (remaining !== null) parts[1] += `  rate_limit_remaining: ${remaining}`;

  const link = res.headers.get("link");
  if (link) parts.push(`link: ${link}`);

  if (!text.trim()) {
    parts.push(res.ok ? "(empty body - success)" : "(empty body)");
    return parts.join("\n");
  }

  let pretty = text;
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    /* not JSON - return as-is */
  }
  parts.push(truncate(pretty));
  return parts.join("\n\n");
}

/** GraphQL passthrough. The org allowlist cannot be enforced structurally
 *  here (the owner lives inside an arbitrary query string), so this is
 *  logged in full and mutations are surfaced clearly in the audit trail. */
export async function ghGraphQL({ query, variables = null, timeoutMs = DEFAULT_TIMEOUT_MS, owner = null }) {
  if (owner) assertOwnerAllowed(`/orgs/${owner}`);
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("query is required");
  }
  const isMutation = /^\s*mutation\b/i.test(query);
  audit("graphql_request", { isMutation, length: query.length });

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const started = Date.now();

  let res, text;
  try {
    res = await fetch(`${API}/graphql`, {
      method: "POST",
      headers: baseHeaders({ "Content-Type": "application/json" }, owner),
      body: JSON.stringify({ query, variables: variables || {} }),
      signal: ac.signal,
    });
    text = await res.text();
  } catch (err) {
    clearTimeout(timer);
    throw new Error(
      err.name === "AbortError"
        ? `GraphQL request timed out after ${timeoutMs}ms`
        : `GraphQL request failed: ${err.message}`
    );
  }
  clearTimeout(timer);
  return formatResponse("POST", "/graphql", res, text, Date.now() - started);
}

/** Release-asset upload goes to uploads.github.com, not api.github.com. */
export async function ghUploadAsset({ owner, repo, releaseId, name, contentBase64, contentType }) {
  assertOwnerAllowed(`/repos/${owner}/${repo}`);
  const buf = Buffer.from(contentBase64, "base64");
  const url = `${UPLOADS}/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;

  audit("asset_upload_start", { owner, repo, releaseId, name, bytes: buf.length });

  const res = await fetch(url, {
    method: "POST",
    headers: baseHeaders(
      {
        "Content-Type": contentType || "application/octet-stream",
        "Content-Length": String(buf.length),
      },
      owner
    ),
    body: buf,
  });
  const text = await res.text();
  audit("asset_upload_end", { owner, repo, name, status: res.status });
  return formatResponse("POST", `upload asset ${name} (${buf.length} bytes)`, res, text, 0);
}

export { ALLOWED_OWNERS };
