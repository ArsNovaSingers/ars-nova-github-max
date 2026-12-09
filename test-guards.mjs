// Guardrail unit tests. No network, no token - pure logic checks on the
// two things that actually protect a full org read/write PAT.
process.env.GITHUB_ALLOWED_OWNERS = "ArsNovaSingers,ColoradoChoralNetwork";
process.env.GITHUB_TOKEN = "default-token";
process.env.GITHUB_TOKEN_COLORADOCHORALNETWORK = "ccn-token";

const { ownerFromPath, assertOwnerAllowed, assertConfirmed, normalisePath, token, tokenEnvName, ownersWithOwnToken } =
  await import("./src/gh.js");

let pass = 0,
  fail = 0;

function check(label, fn, shouldThrow, expectMatch) {
  try {
    fn();
    if (shouldThrow) {
      console.log(`FAIL  ${label} -- expected a refusal, got none`);
      fail++;
    } else {
      console.log(`ok    ${label}`);
      pass++;
    }
  } catch (e) {
    if (!shouldThrow) {
      console.log(`FAIL  ${label} -- unexpected refusal: ${e.message}`);
      fail++;
    } else if (expectMatch && !e.message.includes(expectMatch)) {
      console.log(`FAIL  ${label} -- refused, but message lacked "${expectMatch}"`);
      fail++;
    } else {
      console.log(`ok    ${label} (refused as intended)`);
      pass++;
    }
  }
}

console.log("--- path normalisation ---");
check("bare path gets leading slash", () => {
  if (normalisePath("repos/a/b") !== "/repos/a/b") throw new Error("bad");
}, false);
check("full API url is stripped", () => {
  if (normalisePath("https://api.github.com/repos/a/b") !== "/repos/a/b")
    throw new Error("bad");
}, false);

console.log("\n--- owner extraction ---");
for (const [p, want] of [
  ["/repos/ArsNovaSingers/x", "ArsNovaSingers"],
  ["/orgs/ArsNovaSingers", "ArsNovaSingers"],
  ["/user", null],
  ["/rate_limit", null],
  ["/search/issues?q=x", null],
]) {
  const got = ownerFromPath(p);
  const okp = got === want;
  console.log(`${okp ? "ok   " : "FAIL "} ${p} -> ${got}`);
  okp ? pass++ : fail++;
}

console.log("\n--- org allowlist ---");
check("allowlisted org passes", () => assertOwnerAllowed("/repos/ArsNovaSingers/ars-nova-claude-plugin"), false);
check("case-insensitive match passes", () => assertOwnerAllowed("/repos/arsnovasingers/x"), false);
check("foreign org refused", () => assertOwnerAllowed("/repos/some-other-org/x"), true, "not on this server's allowlist");
check("foreign user repo refused", () => assertOwnerAllowed("/repos/aromis1111/private-thing"), true, "allowlist");
check("token-scoped /user allowed", () => assertOwnerAllowed("/user"), false);

console.log("\n--- confirm gate ---");
check("branch delete NOT gated", () =>
  assertConfirmed("DELETE", "/repos/ArsNovaSingers/x/git/refs/heads/feat/foo", null), false);
check("release create NOT gated", () =>
  assertConfirmed("POST", "/repos/ArsNovaSingers/x/releases", null), false);
check("repo delete IS gated", () =>
  assertConfirmed("DELETE", "/repos/ArsNovaSingers/x", null), true, "DELETE REPO ArsNovaSingers/x");
check("repo delete passes with exact phrase", () =>
  assertConfirmed("DELETE", "/repos/ArsNovaSingers/x", "DELETE REPO ArsNovaSingers/x"), false);
check("repo delete refused on wrong phrase", () =>
  assertConfirmed("DELETE", "/repos/ArsNovaSingers/x", "yes"), true, "irreversible");
check("member removal IS gated", () =>
  assertConfirmed("DELETE", "/orgs/ArsNovaSingers/members/someone", null), true, "REMOVE MEMBER someone");
check("repo transfer IS gated", () =>
  assertConfirmed("POST", "/repos/ArsNovaSingers/x/transfer", null), true, "TRANSFER ArsNovaSingers/x");
check("org delete IS gated", () =>
  assertConfirmed("DELETE", "/orgs/ArsNovaSingers", null), true, "DELETE ORG ArsNovaSingers");

console.log("\n--- per-owner tokens ---");
for (const [label, got, want] of [
  ["env name for ColoradoChoralNetwork", tokenEnvName("ColoradoChoralNetwork"), "GITHUB_TOKEN_COLORADOCHORALNETWORK"],
  ["env name for dashed owner", tokenEnvName("my-org"), "GITHUB_TOKEN_MY_ORG"],
  ["CCN owner uses its own token", token("ColoradoChoralNetwork"), "ccn-token"],
  ["case-insensitive owner uses its own token", token("coloradochoralnetwork"), "ccn-token"],
  ["Ars Nova falls back to default token", token("ArsNovaSingers"), "default-token"],
  ["no owner uses default token", token(null), "default-token"],
  ["owners with own token lists CCN only", ownersWithOwnToken().join(","), "coloradochoralnetwork"],
]) {
  const okp = got === want;
  console.log(`${okp ? "ok   " : "FAIL "} ${label} -> ${got}`);
  okp ? pass++ : fail++;
}
check("unlisted owner still refused", () => assertOwnerAllowed("/repos/SomeoneElse/x"), true, "allowlist");

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
