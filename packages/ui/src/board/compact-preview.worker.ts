import { compactPreview } from "./compact-preview";
self.onmessage = (event: MessageEvent<ArrayBuffer>) => {
  const compact = compactPreview(event.data);
  self.postMessage(compact, { transfer: compact ? [compact] : [] });
};
