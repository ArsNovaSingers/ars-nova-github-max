import {
  ghRequest,
  ghGraphQL,
  ghUploadAsset,
  ALLOWED_OWNERS,
  ownersWithOwnToken,
} from "./gh.js";

/**
 * Tool surface.
 *
 * gh_api is the gloves-off primitive: it reaches every GitHub REST endpoint
 * that exists now or is added later, so this server does not need a code
 * change each time GitHub ships something. The named tools below it are
 * convenience wrappers over that same primitive for the three operations
 * that motivated this build (2026-08-13) - the ones the stock
 * github-mcp-server has never had.
 */
export const TOOLS = [
  {
    name: "gh_api",
    description:
      "Call ANY GitHub REST API endpoint with any HTTP method. This is the full-passthrough tool - " +
      "if GitHub's REST API can do it, this can do it, including everything the stock GitHub connector lacks " +
      "(deleting branches, creating releases, managing Actions, org administration). " +
      `Requests are restricted to these owners: ${ALLOWED_OWNERS.join(", ")}. ` +
      "Each owner can have its own token; calls to /repos/{owner}/... or /orgs/{owner}/... use that owner's token automatically. " +
      "For owner-less paths such as /search/code, pass token_owner to search with that owner's token. " +
      "A few irreversible calls (deleting a repo or org, removing an org member, transferring a repo) " +
      "additionally require an exact confirmation string, which the error message will tell you. " +
      "Never supply that confirmation unless the user explicitly asked for that exact action. " +
      'Example: {method:"DELETE", path:"/repos/ArsNovaSingers/ars-nova-claude-plugin/git/refs/heads/old-branch"}',
    inputSchema: {
      type: "object",
      properties: {
        method: {
          type: "string",
          description: "HTTP method: GET, POST, PATCH, PUT, DELETE. Defaults to GET.",
        },
        path: {
          type: "string",
          description:
            'API path, e.g. "/repos/{owner}/{repo}/branches" or "/user". A full https://api.github.com URL is also accepted.',
        },
        body: {
          type: "object",
          description: "Optional JSON request body for POST/PATCH/PUT.",
        },
        params: {
          type: "object",
          description:
            'Optional query-string parameters, e.g. {per_page: 100, page: 2, state: "open"}.',
        },
        confirm: {
          type: "string",
          description:
            "Only required for gated irreversible operations. The exact phrase is given in the error message when it is needed.",
        },
        timeout_seconds: {
          type: "number",
          description: "Optional. Default 45, max 120.",
        },
        token_owner: {
          type: "string",
          description:
            'Optional. For owner-less paths (/search/..., /user), which allowlisted owner\'s token to use, e.g. "ColoradoChoralNetwork". Ignored when the path names an owner.',
        },
      },
      required: ["path"],
    },
    handler: (a) =>
      ghRequest({
        method: a.method || "GET",
        path: a.path,
        body: a.body ?? null,
        params: a.params ?? null,
        confirm: a.confirm ?? null,
        timeoutMs: Math.min((a.timeout_seconds || 45) * 1000, 120_000),
        tokenOwner: a.token_owner ?? null,
      }),
  },

  {
    name: "gh_graphql",
    description:
      "Run a GitHub GraphQL query or mutation. Use for things the REST API cannot express well - " +
      "Projects v2, cross-repo queries, discussion threads, or fetching many fields in one round trip. " +
      "Note: the owner allowlist cannot be structurally enforced on arbitrary GraphQL, so prefer gh_api " +
      "for write operations where a REST equivalent exists.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The GraphQL query or mutation document." },
        variables: { type: "object", description: "Optional variables object." },
        timeout_seconds: { type: "number", description: "Optional. Default 45, max 120." },
        token_owner: {
          type: "string",
          description: 'Optional. Which allowlisted owner\'s token to use, e.g. "ColoradoChoralNetwork". Default: the main token.',
        },
      },
      required: ["query"],
    },
    handler: (a) =>
      ghGraphQL({
        query: a.query,
        variables: a.variables ?? null,
        timeoutMs: Math.min((a.timeout_seconds || 45) * 1000, 120_000),
        owner: a.token_owner ?? null,
      }),
  },

  {
    name: "delete_branch",
    description:
      "Delete a branch. This is the operation the stock GitHub connector has never had, and the reason " +
      "this server exists. Not confirmation-gated: a deleted branch is recoverable by re-creating a ref " +
      "at its old SHA, so this is treated as ordinary tidy-up. Protected branches will be refused by GitHub itself.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        branch: { type: "string", description: 'Branch name without "refs/heads/", e.g. "feat/my-thing".' },
      },
      required: ["owner", "repo", "branch"],
    },
    handler: (a) =>
      ghRequest({
        method: "DELETE",
        path: `/repos/${a.owner}/${a.repo}/git/refs/heads/${a.branch}`,
      }),
  },

  {
    name: "create_release",
    description:
      "Create a GitHub release, optionally creating its tag. Returns the release id needed by upload_release_asset. " +
      "Per PROJECT_RULES §5, nothing ships without a release - this is the tool that makes that step possible from Claude.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        tag_name: { type: "string", description: 'e.g. "v1.9.4"' },
        target_commitish: {
          type: "string",
          description: 'Branch or SHA the tag points at. Defaults to the repo default branch.',
        },
        name: { type: "string", description: "Release title. Defaults to the tag name." },
        body: { type: "string", description: "Release notes (markdown)." },
        draft: { type: "boolean", description: "Default false." },
        prerelease: { type: "boolean", description: "Default false." },
        generate_release_notes: {
          type: "boolean",
          description: "Let GitHub auto-generate notes from merged PRs. Default false.",
        },
      },
      required: ["owner", "repo", "tag_name"],
    },
    handler: (a) =>
      ghRequest({
        method: "POST",
        path: `/repos/${a.owner}/${a.repo}/releases`,
        body: {
          tag_name: a.tag_name,
          target_commitish: a.target_commitish,
          name: a.name ?? a.tag_name,
          body: a.body,
          draft: a.draft ?? false,
          prerelease: a.prerelease ?? false,
          generate_release_notes: a.generate_release_notes ?? false,
        },
      }),
  },

  {
    name: "upload_release_asset",
    description:
      "Attach a file to an existing release - e.g. the plugin .zip that PROJECT_RULES §5 requires be installed " +
      "from a tagged release rather than an ad-hoc build. Content must be base64-encoded. " +
      "Get release_id from create_release or from GET /repos/{owner}/{repo}/releases.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        release_id: { type: "number" },
        name: { type: "string", description: 'Asset filename, e.g. "ars-nova-core-1.9.4.zip".' },
        content_base64: { type: "string", description: "Base64-encoded file contents." },
        content_type: {
          type: "string",
          description: 'MIME type. Defaults to application/octet-stream. Use application/zip for plugin zips.',
        },
      },
      required: ["owner", "repo", "release_id", "name", "content_base64"],
    },
    handler: (a) =>
      ghUploadAsset({
        owner: a.owner,
        repo: a.repo,
        releaseId: a.release_id,
        name: a.name,
        contentBase64: a.content_base64,
        contentType: a.content_type,
      }),
  },

  // ---------------------------------------------------------------------
  // Named write tools, added v1.1.0 (2026-08-13).
  //
  // These do nothing gh_api cannot already do. They exist because a tool's
  // SCHEMA is what a reader - human or classifier - can judge before the
  // call runs. gh_api takes any method and any path, so "merge PR #4" and
  // "delete the org" are the same tool with different strings, and every
  // call has to be assessed fresh on its arguments.
  //
  // merge_pull_request can only ever merge a pull request. That legibility
  // is what makes a call reviewable, and it is what the previous connector
  // had and this one lost when it was first built. gh_api remains the
  // escape hatch for everything without a named tool.
  // ---------------------------------------------------------------------
  {
    name: "merge_pull_request",
    description:
      "Merge an open pull request. Defaults to a squash merge, which is this org's convention " +
      "(see ans-plugin-publisher). Can only merge a PR - it cannot reach any other endpoint.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        pull_number: { type: "number" },
        merge_method: {
          type: "string",
          description: '"squash" (default), "merge", or "rebase".',
        },
        commit_title: { type: "string", description: "Optional. Defaults to the PR title." },
        commit_message: { type: "string", description: "Optional commit body." },
      },
      required: ["owner", "repo", "pull_number"],
    },
    handler: (a) =>
      ghRequest({
        method: "PUT",
        path: `/repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/merge`,
        body: {
          merge_method: a.merge_method || "squash",
          commit_title: a.commit_title,
          commit_message: a.commit_message,
        },
      }),
  },

  {
    name: "create_pull_request",
    description:
      "Open a pull request from a head branch into a base branch. Cannot merge, and cannot reach " +
      "any endpoint other than pull-request creation.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        title: { type: "string" },
        head: { type: "string", description: "Source branch." },
        base: { type: "string", description: "Target branch. Usually main." },
        body: { type: "string", description: "PR description (markdown)." },
        draft: { type: "boolean" },
      },
      required: ["owner", "repo", "title", "head", "base"],
    },
    handler: (a) =>
      ghRequest({
        method: "POST",
        path: `/repos/${a.owner}/${a.repo}/pulls`,
        body: {
          title: a.title,
          head: a.head,
          base: a.base,
          body: a.body,
          draft: a.draft ?? false,
        },
      }),
  },

  {
    name: "create_or_update_file",
    description:
      "Create or replace a single file on a branch. Content must be base64-encoded. To UPDATE an " +
      "existing file you must pass its current blob sha (from GET contents), which is GitHub's own " +
      "guard against clobbering a change you have not seen. Cannot delete, and cannot reach any " +
      "endpoint other than repository contents.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        path: { type: "string", description: 'Repo-relative path, e.g. "src/index.js".' },
        content_base64: { type: "string", description: "Base64-encoded file contents." },
        message: { type: "string", description: "Commit message." },
        branch: { type: "string", description: "Defaults to the repo default branch." },
        sha: {
          type: "string",
          description: "Current blob sha. Required when replacing an existing file; omit when creating.",
        },
      },
      required: ["owner", "repo", "path", "content_base64", "message"],
    },
    handler: (a) =>
      ghRequest({
        method: "PUT",
        path: `/repos/${a.owner}/${a.repo}/contents/${a.path}`,
        body: {
          message: a.message,
          content: a.content_base64,
          branch: a.branch,
          sha: a.sha,
        },
      }),
  },

  {
    name: "create_repository",
    description:
      "Create a new repository in an allowlisted account. Note that ArsNovaSingers is a GitHub " +
      "USER account, not an organization, so repos are created under /user/repos - POST " +
      "/orgs/ArsNovaSingers/repos returns 404. Cannot delete or modify an existing repo.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        private: { type: "boolean", description: "Default false (public)." },
        auto_init: { type: "boolean", description: "Create an initial commit with a README. Default false." },
      },
      required: ["name"],
    },
    handler: (a) =>
      ghRequest({
        method: "POST",
        path: "/user/repos",
        body: {
          name: a.name,
          description: a.description,
          private: a.private ?? false,
          auto_init: a.auto_init ?? false,
          has_issues: true,
          has_wiki: false,
        },
      }),
  },

  {
    name: "whoami",
    description:
      "Show which GitHub identity this server's token belongs to, and the owners it is allowed to act on. " +
      "Use this first to confirm the connector is wired to the right account.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const me = await ghRequest({ method: "GET", path: "/user" });
      const own = ownersWithOwnToken();
      return (
        `allowed_owners: ${ALLOWED_OWNERS.join(", ")}\n` +
        `owners_with_own_token: ${own.length ? own.join(", ") : "(none; all use GITHUB_TOKEN)"}\n\n${me}`
      );
    },
  },
];
