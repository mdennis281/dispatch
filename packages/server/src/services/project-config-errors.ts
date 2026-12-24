/** How editing, moving or importing a project's config fails, as types. */
import { CmError } from "@dispatch/cli/core";
import { HttpError, type HttpErrorOptions } from "@dispatch/shared";
import { fileFault } from "./git-errors.js";

/**
 * The project cannot take this as it stands: no config dir yet, a hand-broken
 * `project.yaml`, an archive that is not one. A 400 with the reason, because
 * every one of them is something the person can fix and then try again.
 */
export class ProjectConfigError extends HttpError {
  constructor(message: string, options?: HttpErrorOptions) {
    super(400, message, options);
  }
}

/** A `project.yaml` that would not load or save, as an answer. Anything unexpected comes back as it came. */
export function manifestFault(verb: "read" | "save", err: unknown): unknown {
  if (err instanceof CmError) return new ProjectConfigError(err.message, { cause: err });
  return fileFault(verb, "project.yaml", err);
}
