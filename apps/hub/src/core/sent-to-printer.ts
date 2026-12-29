import { AppError } from "@lapin/shared";

/**
 * Says in a failed start whether anything had already been sent to the printer.
 * A caller may offer the same preview again only while nothing was sent.
 */
export function markSentToPrinter(err: unknown, sentToPrinter: boolean): unknown {
  if (!(err instanceof AppError)) {
    return err;
  }
  return new AppError(err.code, err.statusCode, { ...err.details, sentToPrinter });
}

export function isRefusedBeforeSending(err: unknown): boolean {
  return err instanceof AppError && err.details?.["sentToPrinter"] === false;
}
