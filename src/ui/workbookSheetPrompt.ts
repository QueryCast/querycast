import { create } from "zustand";
import type { WorkbookSheet } from "../data/xlsx";

type Prompt = { id: number; fileName: string; sheets: WorkbookSheet[]; answer: (sheet: string | null) => void };

let seq = 0;

/** The open "which sheet?" question for an Excel workbook being added; `WorkbookSheetDialog` asks it. */
export const useWorkbookSheetPrompt = create<{ prompt: Prompt | null }>(() => ({ prompt: null }));

/** Resolves with the chosen sheet's name, or null when the user cancels. */
export function chooseWorkbookSheet(fileName: string, sheets: WorkbookSheet[]): Promise<string | null> {
  useWorkbookSheetPrompt.getState().prompt?.answer(null);
  return new Promise((resolve) => {
    const answer = (sheet: string | null) => {
      if (useWorkbookSheetPrompt.getState().prompt?.answer === answer) useWorkbookSheetPrompt.setState({ prompt: null });
      resolve(sheet);
    };
    useWorkbookSheetPrompt.setState({ prompt: { id: ++seq, fileName, sheets, answer } });
  });
}
