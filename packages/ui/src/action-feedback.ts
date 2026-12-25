import { createContext, useContext, useEffect } from "react";

type LocalFailure = "message_copy" | "image_load" | "image_missing" | "image_decode"
  | "video_load" | "video_missing" | "video_decode";
export const ActionFeedback = createContext<(failure: LocalFailure) => void>(() => {});

export function usePreviewFailure(kind: "image" | "video", scope: string, reason: "load" | "missing" | "decode" | null) {
  const report = useContext(ActionFeedback);
  useEffect(() => {
    if (reason) report(`${kind}_${reason}`);
  }, [report, kind, scope, reason]);
}
