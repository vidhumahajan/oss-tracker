import { test, mock } from "node:test";
import assert from "node:assert/strict";
import {
  useDatabase,
  github,
  githubAccount,
  githubPr,
  logIn,
  memberWithPrs,
  markNeverSynced,
  User,
  PullRequest,
} from "./helpers.js";
import { syncUser, waitForSync } from "../src/services/sync.js";
import { syncDueUsers } from "../src/jobs/syncLoop.js";
import { encrypt } from "../src/utils/crypto.js";

useDatabase();

const HOUR = 60 * 60 * 1000;

// Lets a test sync again without waiting out the 2 minute cooldown.
async function clearCooldown(login) {
  await User.updateOne({ loginLower: login }, { lastSyncNowAt: new Date(Date.now() - HOUR) });
}

test("sync saves merged, open and closed PRs with the right state", async () => {
  const { user } = await memberWithPrs("octo", [
    { repo: "kubescape/kubescape", state: "merged", title: "Fix scan" },
    { repo: "kubescape/kubescape", state: "open" },
    { repo: "dart-lang/sdk", state: "closed" },
  ]);

  const prs = await PullRequest.find({ author: user._id }).sort({ state: 1 });
  assert.deepEqual(prs.map((pr) => pr.state), ["closed", "merged", "open"]);

  const merged = prs.find((pr) => pr.state === "merged");
  assert.equal(merged.repoFullName, "kubescape/kubescape");
  assert.equal(merged.repoKey, "kubescape/kubescape");
  assert.equal(merged.title, "Fix scan");
  assert.ok(merged.mergedAt instanceof Date);
  assert.equal(merged.excluded, false);
  assert.ok(user.lastSyncedAt instanceof Date);
});

test("the search asks only for public PRs outside the user's own repos", async () => {
  await memberWithPrs("octo", [{ repo: "org/repo" }]);
  assert.equal(github.searches[0].q, "author:octo type:pr is:public -user:octo");
});

test("a PR to the user's own repo is never saved, even if GitHub returns one", async () => {
  const { user } = await memberWithPrs("Octo", [
    { repo: "Octo/my-own-project" },
    { repo: "octo/another-one" },
    { repo: "octocat-org/real-project" }, // a different owner whose name merely starts the same
  ]);
  const prs = await PullRequest.find({ author: user._id });
  assert.deepEqual(prs.map((pr) => pr.repoFullName), ["octocat-org/real-project"]);
});

test("syncing twice does not duplicate PRs, and picks up state changes", async () => {
  githubAccount("octo");
  const pr = githubPr("octo", "org/repo", { state: "open" });
  const { agent } = await logIn("octo");
  await agent.post("/api/me/sync");
  assert.equal((await PullRequest.findOne({ githubId: pr.id })).state, "open");

  // The PR gets merged on GitHub.
  pr.state = "closed";
  pr.pull_request.merged_at = new Date().toISOString();
  await clearCooldown("octo");
  await agent.post("/api/me/sync");

  assert.equal(await PullRequest.countDocuments(), 1);
  assert.equal((await PullRequest.findOne({ githubId: pr.id })).state, "merged");
});

test("the second sync only asks for what changed since the first", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo"); // the login runs the first sync
  await agent.post("/api/me/sync");

  assert.equal(github.searches.length, 2);
  assert.doesNotMatch(github.searches[0].q, /updated/);
  assert.match(github.searches[1].q, / updated:>=\d{4}-\d{2}-\d{2}$/);
});

test("more than 100 PRs are fetched page by page", async () => {
  githubAccount("octo");
  for (let i = 0; i < 230; i++) githubPr("octo", `org/repo-${i % 7}`, { daysAgo: i });
  await logIn("octo"); // the login runs the first, full sync

  assert.equal(await PullRequest.countDocuments(), 230);
  assert.deepEqual(github.searches.map((s) => s.page), [1, 2, 3]);
});

test("an admin's exclusion survives a later sync", async () => {
  const { agent, user } = await memberWithPrs("octo", [{ repo: "org/repo" }]);
  await PullRequest.updateOne({ author: user._id }, { excluded: true });

  await clearCooldown("octo");
  await agent.post("/api/me/sync");
  assert.equal((await PullRequest.findOne({ author: user._id })).excluded, true);
});

test("sync refreshes a renamed username", async () => {
  const profile = githubAccount("octo");
  const { agent } = await logIn("octo");
  profile.login = "octo-new";
  github.prs["octo-new"] = [];
  await agent.post("/api/me/sync");

  const user = await User.findOne();
  assert.equal(user.login, "octo-new");
  assert.equal(user.loginLower, "octo-new");
});

test("clicking sync again right away is refused with a wait time", async () => {
  const { agent } = await memberWithPrs("octo", []);
  const searches = github.searches.length;
  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 429);
  assert.match(res.body.error.message, /Try again in \d+ seconds/);
  assert.equal(github.searches.length, searches); // GitHub was not called again
});

test("two syncs for the same user cannot run at once", async () => {
  githubAccount("octo");
  await logIn("octo");
  const user = await User.findOne();

  const results = await Promise.allSettled([syncUser(user._id), syncUser(user._id)]);
  const failed = results.filter((r) => r.status === "rejected");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.status, 409);
});

test("if the GitHub token was revoked, the error is saved and the token dropped", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  const lastGood = (await User.findOne()).lastSyncedAt; // from the sync at login
  github.profiles = {}; // GitHub no longer accepts the token

  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 401);

  const user = await User.findOne().select("+githubToken");
  assert.equal(user.githubToken, undefined);
  assert.match(user.syncError, /Log out and log in again/);
  assert.deepEqual(user.lastSyncedAt, lastGood); // the failed sync does not count

  const me = await agent.get("/api/auth/me");
  assert.match(me.body.user.syncError, /Log out and log in again/);
});

test("a revoked token is not dropped if a fresh login saved a new one during the sync", async () => {
  const { user } = await memberWithPrs("alice", []);
  github.revoked.add("token-for-alice");
  // While the failing sync waits on GitHub, a new login saves a new token.
  const fresh = encrypt("token-for-alice-new");
  github.beforeProfile = async () => {
    github.beforeProfile = null;
    await User.updateOne({ _id: user._id }, { githubToken: fresh });
  };

  await assert.rejects(syncUser(user._id), /GitHub access expired/);
  const after = await User.findById(user._id).select("+githubToken");
  assert.equal(after.githubToken, fresh);
});

test("a GitHub rate limit is reported, keeps the token, and clears on the next good sync", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  github.failSearchWith = 403;

  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 429);
  let user = await User.findOne().select("+githubToken");
  assert.ok(user.githubToken);
  assert.match(user.syncError, /slow down/);

  github.failSearchWith = null;
  await clearCooldown("octo");
  assert.equal((await agent.post("/api/me/sync")).status, 200);
  user = await User.findOne();
  assert.equal(user.syncError, undefined);
});

test("background sync picks up new users and leaves fresh ones alone", async () => {
  githubAccount("fresh");
  githubAccount("stale");
  githubAccount("never");
  await logIn("fresh");
  await logIn("stale");
  await logIn("never");
  await markNeverSynced("fresh", "stale", "never");
  githubPr("never", "org/repo");
  githubPr("stale", "org/repo");

  const now = Date.now();
  await User.updateOne({ loginLower: "fresh" }, { lastSyncedAt: new Date(now - HOUR) });
  await User.updateOne({ loginLower: "stale" }, { lastSyncedAt: new Date(now - 7 * HOUR) });

  await syncDueUsers();

  const synced = github.searches.map((s) => s.q.match(/author:(\S+)/)[1]);
  assert.deepEqual(synced, ["never", "stale"]); // never-synced first, fresh skipped
  assert.equal(await PullRequest.countDocuments(), 2);
});

test("background sync skips banned users, recent failures and users without a token", async () => {
  for (const login of ["banned", "failed", "notoken", "ok"]) {
    githubAccount(login);
    await logIn(login);
  }
  await markNeverSynced("banned", "failed", "notoken", "ok");
  await User.updateOne({ loginLower: "banned" }, { banned: true });
  await User.updateOne({ loginLower: "failed" }, { lastSyncAttemptAt: new Date() });
  await User.updateOne({ loginLower: "notoken" }, { $unset: { githubToken: 1 } });

  await syncDueUsers();
  const synced = github.searches.map((s) => s.q.match(/author:(\S+)/)[1]);
  assert.deepEqual(synced, ["ok"]);
});

test("one failing user does not stop the background sync for the others", async () => {
  githubAccount("broken");
  githubAccount("fine");
  await logIn("broken");
  await logIn("fine");
  await markNeverSynced("broken", "fine");
  delete github.profiles["token-for-broken"];

  await syncDueUsers();
  assert.ok((await User.findOne({ loginLower: "fine" })).lastSyncedAt);
  assert.ok((await User.findOne({ loginLower: "broken" })).syncError);
});

test("background sync handles at most 5 users per round", async () => {
  for (let i = 0; i < 8; i++) {
    githubAccount(`user${i}`);
    await logIn(`user${i}`);
  }
  await markNeverSynced(...Array.from({ length: 8 }, (_, i) => `user${i}`));
  await syncDueUsers();
  assert.equal(await User.countDocuments({ lastSyncedAt: { $ne: null } }), 5);
  await syncDueUsers();
  assert.equal(await User.countDocuments({ lastSyncedAt: { $ne: null } }), 8);
});

// ---------- When GitHub is disconnected ----------

const DISCONNECTED = "GitHub is disconnected. Log in again to keep your pull requests updating.";

test("who am I says GitHub is connected while we hold a working token", async () => {
  const { agent } = await memberWithPrs("octo", []);
  const me = await agent.get("/api/auth/me");
  assert.equal(me.body.user.githubDisconnected, false);
});

test("who am I says GitHub is disconnected when the token is missing", async () => {
  const { agent } = await memberWithPrs("octo", []);
  await User.updateOne({ loginLower: "octo" }, { $unset: { githubToken: 1 } });
  const me = await agent.get("/api/auth/me");
  assert.equal(me.body.user.githubDisconnected, true);
});

test("who am I says GitHub is disconnected after GitHub rejected the token in a sync", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  github.revoked.add("token-for-octo");
  assert.equal((await agent.post("/api/me/sync")).status, 401);

  const me = await agent.get("/api/auth/me");
  assert.equal(me.body.user.githubDisconnected, true);
});

test("who am I says GitHub is disconnected after GitHub rejected the token in a background sync", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  await markNeverSynced("octo");
  github.revoked.add("token-for-octo");
  await syncDueUsers();

  const me = await agent.get("/api/auth/me");
  assert.equal(me.body.user.githubDisconnected, true);
});

test("logging in again reconnects GitHub and clears the old error", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  github.revoked.add("token-for-octo");
  await agent.post("/api/me/sync");

  // The notice's button starts a login that returns to the same page.
  const { agent: again, callback } = await logIn("octo", { next: "/u/octo" });
  assert.equal(callback.headers.location, "http://localhost:5173/u/octo");
  const me = await again.get("/api/auth/me");
  assert.equal(me.body.user.githubDisconnected, false);
  assert.equal(me.body.user.syncError, null);
});

test("Sync now without a token says GitHub is disconnected, without calling GitHub", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  await User.updateOne({ loginLower: "octo" }, { $unset: { githubToken: 1 } });
  github.searches = [];

  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 400);
  assert.equal(res.body.error.message, DISCONNECTED);
  assert.equal(github.searches.length, 0);
});

test("the cooldown never hides the disconnected message", async () => {
  const { agent } = await memberWithPrs("octo", []); // a sync just ran, so the cooldown is on
  await User.updateOne({ loginLower: "octo" }, { $unset: { githubToken: 1 } });

  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 400);
  assert.equal(res.body.error.message, DISCONNECTED);
});

test("a Sync now click that found no token does not start the cooldown", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  await User.updateOne({ loginLower: "octo" }, { $unset: { githubToken: 1 } });
  assert.equal((await agent.post("/api/me/sync")).status, 400);

  // The member logs in again and clicks straight away.
  const { agent: again } = await logIn("octo");
  assert.equal((await again.post("/api/me/sync")).status, 200);
});

test("a Sync now click that reached GitHub and failed still starts the cooldown", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  github.failSearchWith = 403;
  assert.equal((await agent.post("/api/me/sync")).status, 429);

  github.failSearchWith = null;
  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 429);
  assert.match(res.body.error.message, /You synced a moment ago/);
});

test("a failed background sync does not block Sync now", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  await markNeverSynced("octo");
  github.failSearchWith = 403;
  await syncDueUsers();
  assert.match((await User.findOne()).syncError, /slow down/);

  github.failSearchWith = null;
  const res = await agent.post("/api/me/sync");
  assert.equal(res.status, 200);
  assert.equal((await User.findOne()).syncError, undefined);
});

test("a successful background sync does not block Sync now either", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  await markNeverSynced("octo");
  await syncDueUsers();
  assert.ok((await User.findOne()).lastSyncedAt); // the background sync ran
  assert.equal((await agent.post("/api/me/sync")).status, 200);
});

// ---------- A login repairs everything ----------

test("logging in clears the old sync error and syncs straight away", async () => {
  const owner = await memberWithPrs("the-owner", []); // an admin, to read the Members list
  githubAccount("octo");
  await logIn("octo");
  await User.updateOne({ loginLower: "octo" }, { syncError: "GitHub access expired. Log out and log in again." });
  githubPr("octo", "org/repo"); // merged on GitHub since the last sync

  // The error is gone as soon as the login lands, before the sync ends.
  const { agent } = await logIn("octo", { waitForLoginSync: false });
  const user = await User.findOne({ loginLower: "octo" });
  assert.equal(user.syncError, undefined);
  await waitForSync(user._id);

  assert.equal(await PullRequest.countDocuments({ author: user._id }), 1);
  assert.equal((await agent.get("/api/auth/me")).body.user.syncError, null);
  const members = await owner.agent.get("/api/admin/users");
  assert.equal(members.body.items.find((m) => m.login === "octo").syncError, null);
});

test("a login during a sync with the old token still ends with no error", async () => {
  githubAccount("octo");
  await logIn("octo");
  const user = await User.findOne();
  github.revoked.add("token-for-octo");
  // While the old token's sync waits on GitHub, the member logs in again.
  github.beforeProfile = async () => {
    github.beforeProfile = null;
    await logIn("octo", { waitForLoginSync: false });
  };

  await assert.rejects(syncUser(user._id), /GitHub access expired/);
  await waitForSync(user._id); // the login's own sync, after the old one

  const after = await User.findById(user._id).select("+githubToken");
  assert.equal(after.syncError, undefined);
  assert.ok(after.githubToken);
});

test("a first login syncs too, so the member does not land on an empty page", async () => {
  githubAccount("octo");
  githubPr("octo", "org/repo");
  await logIn("octo");

  const user = await User.findOne();
  assert.ok(user.lastSyncedAt);
  assert.equal(await PullRequest.countDocuments(), 1);
});

test("a banned member's login starts no sync", async () => {
  githubAccount("octo");
  await logIn("octo");
  await User.updateOne({ loginLower: "octo" }, { banned: true });
  github.searches = [];

  const { callback } = await logIn("octo");
  assert.equal(callback.headers.location, "http://localhost:5173/?error=suspended");
  assert.equal(github.searches.length, 0);
});

test("Sync now while the login's sync runs waits for it instead of calling GitHub again", async () => {
  githubAccount("octo");
  await logIn("octo");
  await markNeverSynced("octo");
  const user = await User.findOne();

  const fromLogin = syncUser(user._id);
  const fromButton = syncUser(user._id, { fromSyncNow: true });
  assert.deepEqual(await fromButton, await fromLogin);
  assert.equal(github.searches.length, 1);
  // The member's click did reach GitHub, so the cooldown starts.
  assert.ok((await User.findOne()).lastSyncNowAt);
});

// ---------- Tracing lost tokens ----------

const REMOVED_LINE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z GitHub token removed for octo: GitHub rejected the (.+) \(status (\d+)\)$/;

test("removing a rejected token logs one line with the time, username, call and status", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  const stored = (await User.findOne().select("+githubToken")).githubToken;
  github.revoked.add("token-for-octo");
  const warn = mock.method(console, "warn", () => {});

  assert.equal((await agent.post("/api/me/sync")).status, 401);

  assert.equal(warn.mock.callCount(), 1);
  const line = warn.mock.calls[0].arguments.join(" ");
  const [, call, status] = line.match(REMOVED_LINE);
  assert.equal(call, "profile request");
  assert.equal(status, "401");
  assert.ok(!line.includes("token-for-octo"));
  assert.ok(!line.includes(stored));
});

test("a token rejected by the search in a background sync is logged with that call", async () => {
  githubAccount("octo");
  await logIn("octo");
  await markNeverSynced("octo");
  // GitHub accepts the profile request, then rejects the token for the search.
  github.beforeProfile = async () => {
    github.beforeProfile = null;
    github.revoked.add("token-for-octo");
  };
  const warn = mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {}); // the sync loop's own "Sync failed" line

  await syncDueUsers();

  assert.equal((await User.findOne().select("+githubToken")).githubToken, undefined);
  assert.equal(warn.mock.callCount(), 1);
  const [, call, status] = warn.mock.calls[0].arguments.join(" ").match(REMOVED_LINE);
  assert.equal(call, "search");
  assert.equal(status, "401");
});

test("nothing is logged when no token is removed", async () => {
  githubAccount("octo");
  const { agent } = await logIn("octo");
  const warn = mock.method(console, "warn", () => {});

  github.failSearchWith = 403; // a rate limit keeps the token
  await agent.post("/api/me/sync");
  await User.updateOne({ loginLower: "octo" }, { $unset: { githubToken: 1 } });
  await agent.post("/api/me/sync"); // no token to remove

  assert.equal(warn.mock.callCount(), 0);
});

test("a token a fresh login replaced during the sync is kept, and nothing is logged", async () => {
  const { user } = await memberWithPrs("alice", []);
  github.revoked.add("token-for-alice");
  github.beforeProfile = async () => {
    github.beforeProfile = null;
    await User.updateOne({ _id: user._id }, { githubToken: encrypt("token-for-alice-new") });
  };
  const warn = mock.method(console, "warn", () => {});

  await assert.rejects(syncUser(user._id), /GitHub access expired/);
  assert.equal(warn.mock.callCount(), 0);
});
