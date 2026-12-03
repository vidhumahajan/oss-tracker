// Copies a user's pull requests from GitHub into our database.
import { User } from "../models/User.js";
import { PullRequest } from "../models/PullRequest.js";
import { fetchGithubProfile, searchPullRequests } from "./github.js";
import { decrypt } from "../utils/crypto.js";
import { HttpError } from "../utils/httpError.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 10; // GitHub search returns at most 1000 results
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Syncs running right now, by user id. Stops two syncs for the same
// person from running at once (for example a double click on "Sync now").
// Each entry: { promise, fromSyncNow }.
const syncing = new Map();

// Shown when we hold no GitHub token for the member, or GitHub rejected it.
export const GITHUB_DISCONNECTED = "GitHub is disconnected. Log in again to keep your pull requests updating.";

// Do we still hold a GitHub token for this user? A token GitHub rejected
// is dropped (see the end of syncUser), so this also covers that case.
export async function hasGithubToken(userId) {
  return Boolean(await User.exists({ _id: userId, githubToken: { $exists: true } }));
}

// Turns one GitHub search result into a database write.
function toUpsert(item, authorId) {
  const repoFullName = item.repository_url.replace("https://api.github.com/repos/", "");
  const mergedAt = item.pull_request?.merged_at || null;

  return {
    updateOne: {
      filter: { githubId: item.id },
      update: {
        $set: {
          author: authorId,
          repoFullName,
          repoKey: repoFullName.toLowerCase(),
          number: item.number,
          title: String(item.title || "").slice(0, 300),
          url: item.html_url,
          // GitHub says "closed" for both merged and rejected PRs.
          // merged_at tells them apart.
          state: mergedAt ? "merged" : item.state,
          isDraft: Boolean(item.draft),
          openedAt: item.created_at,
          mergedAt,
          closedAt: item.closed_at,
          githubUpdatedAt: item.updated_at,
        },
        // Only when the PR is new. An admin's "excluded" choice survives later syncs.
        $setOnInsert: { excluded: false },
      },
      // Upsert: update the PR if we have it, insert it if we do not.
      upsert: true,
    },
  };
}

// fromSyncNow: the member clicked "Sync now". Such a sync, once it really
// reaches GitHub, starts the button's cooldown (see routes/me.js).
// A click while another sync for the member runs (say the one a login
// started) waits for that sync instead of being refused.
export function syncUser(userId, { fromSyncNow = false } = {}) {
  const key = String(userId);
  const running = syncing.get(key);
  if (running) {
    if (!fromSyncNow) {
      return Promise.reject(new HttpError(409, "A sync is already running for this account."));
    }
    running.fromSyncNow = true;
    return running.promise;
  }
  const state = { fromSyncNow, syncAgain: false, promise: null };
  syncing.set(key, state);
  state.promise = runSync(userId, state).finally(() => {
    syncing.delete(key);
    if (state.syncAgain) syncAfterLogin(userId); // a login came in meanwhile
  });
  return state.promise;
}

// After a successful login: sync in the background, so the member's
// pull requests and any old error are up to date without a click.
// A sync already running uses the old token and may fail, writing an old
// error back, so we ask it to start a new sync once it ends.
// A failure is already saved on the user by runSync.
export function syncAfterLogin(userId) {
  const running = syncing.get(String(userId));
  if (running) {
    running.syncAgain = true;
    return;
  }
  syncUser(userId).catch((err) => {
    console.error(`Sync after login failed for user ${userId}: ${err.message}`);
  });
}

// Settles once no sync is running for the member. Used by tests too.
export async function waitForSync(userId) {
  let running;
  while ((running = syncing.get(String(userId)))) {
    await running.promise.catch(() => {});
  }
}

async function runSync(userId, state) {
  const startedAt = new Date();
  let storedToken;
  let login;
  let ran = false; // true once we start calling GitHub
  try {
    const user = await User.findById(userId).select("+githubToken");
    storedToken = user?.githubToken;
    login = user?.login;
    if (!user || !user.githubToken) {
      throw new HttpError(400, GITHUB_DISCONNECTED);
    }
    const githubToken = decrypt(user.githubToken);
    ran = true;

    // Refresh the profile first. People rename their accounts, and the
    // search below needs the current username.
    const profile = await fetchGithubProfile(githubToken);
    user.login = profile.login;
    user.loginLower = profile.login.toLowerCase();
    user.name = profile.name;
    user.avatarUrl = profile.avatar_url;
    login = profile.login;

    // First sync: everything. Later syncs: only what changed since last
    // time, with one day of overlap so nothing slips through.
    const since = user.lastSyncedAt
      ? new Date(user.lastSyncedAt.getTime() - ONE_DAY_MS).toISOString().slice(0, 10)
      : null;

    let saved = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = await searchPullRequests(githubToken, user.login, { since, page });

      const writes = items
        // The search already leaves out the user's own repos. Checked again
        // here so the rule holds even if the search ever behaves differently.
        .filter((item) => !item.repository_url.toLowerCase().includes(`/repos/${user.loginLower}/`))
        .map((item) => toUpsert(item, user._id));

      if (writes.length > 0) {
        await PullRequest.bulkWrite(writes);
        saved += writes.length;
      }
      if (items.length < PAGE_SIZE) break; // that was the last page
    }

    user.lastSyncedAt = startedAt;
    user.lastSyncAttemptAt = startedAt;
    user.syncError = undefined;
    if (state.fromSyncNow) user.lastSyncNowAt = startedAt;
    await user.save();

    return { saved };
  } catch (err) {
    // Remember why it failed, so the user and the admins can see it.
    const failed = { lastSyncAttemptAt: startedAt, syncError: err.message };
    if (state.fromSyncNow && ran) failed.lastSyncNowAt = startedAt;
    await User.updateOne({ _id: userId }, { $set: failed });
    // A revoked token will never work again. Drop it so we stop trying
    // until the user logs in and gives us a new one. Only that exact token:
    // a login during the sync may already have saved a fresh, working one.
    if (err.kind === "unauthorized" && storedToken) {
      const dropped = await User.updateOne({ _id: userId, githubToken: storedToken }, { $unset: { githubToken: 1 } });
      if (dropped.modifiedCount > 0) logTokenRemoved(login, err);
    }
    throw err;
  }
}

// One line per removed token, so we can trace why members get logged out
// of GitHub. Never print the token itself.
function logTokenRemoved(login, err) {
  console.warn(
    `${new Date().toISOString()} GitHub token removed for ${login}: GitHub rejected the ${err.call} (status ${err.githubStatus})`
  );
}
