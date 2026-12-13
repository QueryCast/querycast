import { create } from "zustand";
import type { ConnectResult, ReplaceAccountRequest } from "./googleConnection";

type PromptState = {
  request: ReplaceAccountRequest | null;
  settle: ((result: ConnectResult | null) => void) | null;
};

export const useReplaceAccountPrompt = create<PromptState>(() => ({ request: null, settle: null }));

export function askToReplaceAccount(request: ReplaceAccountRequest): Promise<ConnectResult | null> {
  useReplaceAccountPrompt.getState().settle?.(null);
  return new Promise((resolve) => {
    const settle = (result: ConnectResult | null) => {
      if (useReplaceAccountPrompt.getState().settle === settle) useReplaceAccountPrompt.setState({ request: null, settle: null });
      resolve(result);
    };
    useReplaceAccountPrompt.setState({ request, settle });
  });
}
