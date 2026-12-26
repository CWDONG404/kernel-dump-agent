import { W, H, type Scene } from './layout'

export type CanvasSize = { w: number; h: number }
const within = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

/** 缩略全景选中节点或连线后只平移和缩放同一布局。优先容纳当前选择、直接相连节点和走线。
 * 较深的关系留给显式聚焦，超宽邻域则确保当前目标完整可见。
 */
export function detailFrame(scene: Scene, selection: string, size: CanvasSize) {
  if (size.w < 260 || size.h < 170) return
  const node = scene.map.get(selection)
  const edge = node ? undefined : scene.paths.find((p) => p.id === selection)
  const target = node ?? (edge && scene.map.get(edge.to))
  if (!target) return
  const paths = edge ? [edge] : scene.paths.filter((p) => p.from === selection || p.to === selection)
  const direct = new Set([target.id, ...paths.flatMap((p) => [p.from, p.to])])
  const boxes = scene.placed.filter((n) => direct.has(n.id))
  const places = [...boxes, ...boxes.map((n) => ({ x: n.x + W, y: n.y + H })), ...paths.flatMap((p) => p.points)]
  const xs = places.map((p) => p.x),
    ys = places.map((p) => p.y)
  const left = Math.min(...xs),
    right = Math.max(...xs),
    top = Math.min(...ys),
    bottom = Math.max(...ys)
  // 底部工具栏、顶部选线说明与节点文字之间预留空间。
  const px = 22,
    py = edge ? 47 : 14
  const w = size.w - px * 2,
    h = size.h - py - 58
  const z = within(Math.min(w / (right - left), h / (bottom - top)), 0.88, 1.13)
  const axis = (a: number, b: number, start: number, span: number, pos: number, len: number) => {
    const offset = start + (span - (b - a) * z) / 2 - a * z
    if (len * z > span) return start + (span - len * z) / 2 - pos * z
    return within(offset, start - pos * z, start + span - (pos + len) * z)
  }
  return { z, x: axis(left, right, px, w, target.x, W), y: axis(top, bottom, py, h, target.y, H) }
}
