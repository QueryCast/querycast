/** Thrown when the query needs something the dialect cannot express. Shown to the author as the widget's error. */
export class DialectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DialectError";
  }
}
