/**
 * Clone a GitHub repository for import. Public repositories clone anonymously, exactly as before.
 * When that is refused and GitHub is connected (Home › Work), the clone is tried once more with
 * the connection's token, so a private repository the person can see imports the same way.
 */
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { defaultGit } from "./finish-it-git";
import { defaultGitClone, gitMissingFromClone } from "./projects";

type Clone = typeof defaultGitClone;

/** What git says when a repository is private, missing, or needs a login it was not given. */
const NEEDS_LOGIN = /repository not found|authentication failed|could not read username|terminal prompts disabled|access denied|HTTP 40[134]|error: 40[134]/i;

export async function cloneGitHubRepository(opts: {
  url: string;
  dir: string;
  signal?: AbortSignal | undefined;
  /** Git environment carrying the GitHub connection, or null when GitHub is not connected. */
  authEnv: () => Promise<NodeJS.ProcessEnv | null>;
  clone?: Clone;
  commit?: string;
}): Promise<{ authenticated: boolean }> {
  const clone = opts.clone ?? defaultGitClone;
  const checkout = async () => {
    if (!opts.commit) return;
    opts.signal?.throwIfAborted();
    const result = await defaultGit(["checkout", "--detach", opts.commit], { cwd: opts.dir });
    if (result.exitCode !== 0) throw new Error("The revision from Workspace is unavailable in this repository.");
    opts.signal?.throwIfAborted();
  };
  try {
    await clone(opts.url, opts.dir, opts.signal, opts.commit ? { full: true } : undefined);
    await checkout();
    return { authenticated: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (opts.signal?.aborted || gitMissingFromClone(error) || !NEEDS_LOGIN.test(message)) throw error;
    const env = await opts.authEnv();
    if (!env) throw new Error("GitHub did not allow reading this repository. If it is private, connect GitHub under Home › Work, then import again.");
    // The refused clone may have left files behind; start the second try clean. Only the contents
    // go: the folder itself is the caller's reservation of this name, and releasing it even for a
    // moment would let another import take it.
    for (const entry of await readdir(opts.dir)) await rm(join(opts.dir, entry), { recursive: true, force: true });
    try {
      await clone(opts.url, opts.dir, opts.signal, { env, full: true });
    } catch (retry) {
      if (opts.signal?.aborted) throw retry;
      const detail = retry instanceof Error ? retry.message : String(retry);
      throw new Error(NEEDS_LOGIN.test(detail)
        ? "Your GitHub connection cannot read this repository. Check the address, and that the connected account has access to it."
        : detail);
    }
    await checkout();
    return { authenticated: true };
  }
}
