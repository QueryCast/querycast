import { addFile } from "./actions";

let queue = Promise.resolve();

/** One after another, across drops too: DuckDB runs one statement at a time, and only one sheet question shows at once. */
export function addFiles(files: File[]): Promise<void> {
  const run = queue.then(async () => {
    for (const file of files) await addFile(file);
  });
  queue = run.catch(() => {});
  return run;
}
