type StudioMap = { width: number; height: number; pixels: Uint16Array };
let pending: Promise<StudioMap | null> | undefined;

// A single texture per page. Never hold a worker or WebGL context after baking.
export function studioMap() {
  return (pending ??= new Promise<StudioMap | null>((resolve) => {
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined")
      return resolve(null);
    let worker: Worker | undefined;
    const finish = (data: StudioMap | null) => {
      clearTimeout(timer);
      worker?.terminate();
      resolve(data);
    };
    const timer = setTimeout(() => finish(null), 4000);
    try {
      worker = new Worker(new URL("./studio-map.worker.ts", import.meta.url), { type: "module" });
      worker.onerror = () => finish(null);
      worker.onmessageerror = () => finish(null);
      worker.onmessage = (e) => {
        const data = e.data;
        finish(
          data?.pixels instanceof Uint16Array && data.pixels.length === 4 * data.width * data.height
            ? data
            : null,
        );
      };
      worker.postMessage("bake");
    } catch {
      finish(null);
    }
  }));
}
