import { H, W, type Position } from '../../shared/v2/layout'

type Size = { w: number; h: number }
type Camera = Position & { z: number }

// 详情面板增高后只移动被裁切的距离，保留缩放级别与其余上下文。
export function revealNode(camera: Camera, size: Size, node: Position) {
  const { x, y, z } = camera
  const axis = (offset: number, at: number, span: number, limit: number) => {
    const start = at * z
    const length = span * z
    if (length + 16 > limit) return (limit - length) / 2 - start
    return Math.max(8 - start, Math.min(offset, limit - 8 - (at + span) * z))
  }
  return { x: axis(x, node.x, W, size.w), y: axis(y, node.y, H, size.h), z }
}

// 缩略图两侧的留白不能把主图定位到场景外。比窗口窄的轴居中。
export function locatePoint(
  size: Size,
  scene: { width: number; height: number },
  z: number,
  point: Position
) {
  const axis = (length: number, extent: number, coord: number) => {
    const gap = extent - length * z
    return gap >= 0 ? gap / 2 : Math.max(gap, Math.min(0, extent / 2 - coord * z))
  }
  return { x: axis(scene.width, size.w, point.x), y: axis(scene.height, size.h, point.y), z }
}
