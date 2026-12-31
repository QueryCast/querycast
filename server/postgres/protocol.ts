import { BufferReader } from "pg-protocol/dist/buffer-reader.js";

/**
 * pg reads an error or notice until a NUL, and past the end of what arrived it reads "" forever: one unterminated
 * message from a hostile server would freeze this process. Thrown here, the error closes that connection.
 */
const read = BufferReader.prototype.string;
BufferReader.prototype.string = function (length) {
  if (length > 0 && this["offset"] >= this["buffer"].length) throw new Error("A message from the server ended early");
  return read.call(this, length);
};
