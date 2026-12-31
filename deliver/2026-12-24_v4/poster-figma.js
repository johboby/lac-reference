// LAC -> Figma plugin bridge (deterministic; not executed in real Figma)
// 节点顺序、画布尺寸、颜色与文本均来自 LAC IR；语义路径保留在 node.name。
async function main() {
  await figma.loadFontAsync({ family: "Inter", style: "Regular" });
  const frame = figma.createFrame();
  frame.name = "LAC poster-2026-12-24-timeline";
  frame.resize(240, 126);
  const nodes = [
    { t: "RECTANGLE", name: "/装饰/徽标", x: 12, y: 96, w: 24, h: 24, o: 1, c: [0.815686, 0.007843, 0.105882] },
    { t: "TEXT", name: "/文案/副标题", x: 12, y: 32, w: 208, h: 16, o: 1, c: [0.231373, 0.509804, 0.964706], s: "语义 · 纯函数 · 测量", fs: 10 },
    { t: "TEXT", name: "/视觉/中文标注", x: 10, y: 52, w: 220, h: 20, o: 1, c: [0.086275, 0.137255, 0.231373], s: "图层即代码", fs: 16 },
    { t: "TEXT", name: "/文案/主标题", x: 12, y: 10, w: 208, h: 20, o: 1, c: [0.086275, 0.137255, 0.231373], s: "Layers as Code", fs: 14 },
    { t: "RECTANGLE", name: "/主体/人物", x: 96, y: 30, w: 72, h: 70, o: 1, c: [0.909804, 0.721569, 0.607843] },
    { t: "RECTANGLE", name: "/背景", x: 0, y: 0, w: 240, h: 126, o: 1, c: [0.933333, 0.94902, 0.972549] },
  ];
  for (const d of nodes) {
    const node = d.t === "TEXT" ? figma.createText() : figma.createRectangle();
    node.name = d.name;
    node.resize(d.w, d.h);
    node.x = d.x; node.y = d.y;
    node.opacity = d.o;
    node.fills = [{ type: "SOLID", color: { r: d.c[0], g: d.c[1], b: d.c[2] } }];
    if (d.t === "TEXT") { node.characters = d.s; node.fontSize = d.fs; }
    frame.appendChild(node);
  }
  figma.currentPage.appendChild(frame);
  figma.viewport.scrollAndZoomIntoView([frame]);
}
main();
