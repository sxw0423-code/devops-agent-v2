import { optimizeLayout, type LayoutRequest } from './archLayout';

self.onmessage = async ({ data }: MessageEvent<LayoutRequest>) => {
  try {
    self.postMessage({ graph: await optimizeLayout(data) });
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : '无法计算布局' });
  }
};
