/** How saving a project memory is refused, as a type. */
import { HttpError } from "@dispatch/shared";

/** A name or project id nothing can be saved under. A 400: the caller sent it. */
export class MemoryRefused extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}
