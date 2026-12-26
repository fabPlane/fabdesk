import { CoreHttpError } from "./CoreClient";

/** True when the core itself answered that it has no such item, as opposed to being unreachable. */
export function isNotFoundError(error: unknown): boolean {
  return error instanceof CoreHttpError && error.status === 404;
}

/**
 * Confirms that the core no longer has a project before the app leaves it. One 404 is not enough:
 * a manifest that is unreadable for a moment also answers 404, and the person may be mid-edit.
 * A project still in the list is kept; a failed list read rejects, and the caller keeps the project.
 */
export async function projectIsGone(
  client: { listProjects(): Promise<ReadonlyArray<{ id: string }>> },
  projectId: string,
): Promise<boolean> {
  return !(await client.listProjects()).some((project) => project.id === projectId);
}
