/** `truncated`: a live source returned only the first rows of a larger result. */
export type QueryResult = { columns: string[]; rows: unknown[][]; truncated?: boolean };
