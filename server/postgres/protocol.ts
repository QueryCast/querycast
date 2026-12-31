import type { Socket } from "node:net";
import type pg from "pg";
import { BufferReader } from "pg-protocol/dist/buffer-reader.js";

/**
 * pg reads an error or notice until a NUL, and past the end of what arrived it reads "" forever: one unterminated
 * message from a hostile server would freeze this process.
 */
const read = BufferReader.prototype.string;
BufferReader.prototype.string = function (length) {
  if (length > 0 && this["offset"] >= this["buffer"].length) throw new Error("A message from the server ended early");
  return read.call(this, length);
};

/** pg parses inside the socket's own event, where an error over a malformed message could end this process. It closes the connection instead. */
export function closeOnMalformed(connection: pg.Connection): void {
  const target = connection as unknown as { attachListeners(stream: Pick<Socket, "on">): void };
  const attach = target.attachListeners;
  target.attachListeners = (stream) =>
    attach.call(target, {
      on: (event: string, listener: (...args: unknown[]) => void) =>
        (stream as Socket).on(event, (...args: unknown[]) => {
          try {
            listener(...args);
          } catch (error) {
            (stream as Socket).destroy(error as Error);
          }
        }),
    } as Pick<Socket, "on">);
}
