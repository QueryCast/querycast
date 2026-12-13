import type { TablePageSize } from "./types";

export const TABLE_PAGE_SIZES: readonly TablePageSize[] = [10, 25, 50, 100];

export function isTablePageSize(value: unknown): value is TablePageSize {
  return TABLE_PAGE_SIZES.some((size) => size === value);
}
