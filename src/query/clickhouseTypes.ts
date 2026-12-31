/** `Nullable(LowCardinality(T))` and the like, down to T. A SimpleAggregateFunction column holds plain values of its type. */
export function clickhouseBaseType(type: string): string {
  const wrapped = /^(?:(?:Nullable|LowCardinality)\(|SimpleAggregateFunction\(\w+, )(.*)\)$/s.exec(type.trim());
  return wrapped ? clickhouseBaseType(wrapped[1]!) : type.trim();
}

/** Backslashes escape in ClickHouse's strings. */
export function clickhouseString(text: string): string {
  if (text.includes("\0")) throw new Error("SQL string literal must not contain NUL bytes");
  return `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
