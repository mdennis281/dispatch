/**
 * What the plugin host throws at a caller, each with the HTTP status it answers.
 * Re-exported by `../service.ts`, which is where everyone else imports them from.
 */
import { HttpError } from "@dispatch/shared";

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A settings write refused by the plugin's schema — every reason, for the 400 and for `ctx.settings.set`'s throw. */
export class PluginSettingsInvalid extends HttpError {
  constructor(
    readonly pluginId: string,
    readonly errors: string[],
  ) {
    super(400, `settings for "${pluginId}" do not match its schema — ${errors.join("; ")}`, { detail: { errors } });
  }
}

/** A lifecycle request the host refuses (built-in, still activating) or could not carry out; `status` is the HTTP answer. */
export class PluginLifecycleError extends HttpError {
  constructor(message: string, status: number) {
    super(status, message);
  }
}

export class PluginNotFound extends HttpError {
  constructor(id: string) {
    super(404, `no plugin "${id}"`);
  }
}
