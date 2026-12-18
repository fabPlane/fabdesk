import { DataUtils, PMREMGenerator, WebGLRenderer } from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

// No board geometry enters the worker. Bake the standard reflection map once
// while KiCad prepares the board, then hand the packed texture to the viewer.
self.onmessage = () => {
  try {
    const canvas = new OffscreenCanvas(1, 1);
    const renderer = new WebGLRenderer({ canvas });
    const room = new RoomEnvironment();
    const generator = new PMREMGenerator(renderer);
    const target = generator.fromScene(room, 0.04);
    const { width, height } = target;
    renderer.setRenderTarget(target);
    const gl = renderer.getContext();
    const floats = new Float32Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, floats);
    if (gl.getError() !== gl.NO_ERROR || !floats.some((n) => n > 0))
      throw Error("Unreadable reflection map");
    const pixels = Uint16Array.from(floats, (n) => DataUtils.toHalfFloat(n));
    renderer.setRenderTarget(null);
    target.dispose();
    generator.dispose();
    room.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    self.postMessage({ width, height, pixels }, { transfer: [pixels.buffer] });
  } catch {
    self.postMessage(null);
  }
};
