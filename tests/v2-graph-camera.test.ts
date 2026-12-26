import assert from 'node:assert/strict'
import test from 'node:test'
import { locatePoint, revealNode } from '../src/renderer/v2/graph-camera'
import { H, W } from '../src/shared/v2/layout'

test('详情增高后下排标题、证据和选框全部留在画布内，保持原缩放', () => {
  const original = { x: 0, y: 0, z: 0.84 }
  const size = { w: 835, h: 287 }
  for (const node of [
    { x: 594, y: 342 },
    { x: 866, y: 342 }
  ]) {
    const cam = revealNode(original, size, node)
    assert.equal(cam.z, original.z)
    assert.equal(cam.y + (node.y + H) * cam.z, size.h - 8)
    assert(cam.x + (node.x + W) * cam.z <= size.w - 8)
    assert.deepEqual(revealNode(cam, size, node), cam)
  }
  assert.deepEqual(revealNode(original, size, { x: 50, y: 196 }), original)
})

test('全景定位按可用面积居中，拖入留白时约束到场景边界', () => {
  const size = { w: 800, h: 300 }
  const view = { width: 1600, height: 2400 }
  assert.deepEqual(locatePoint(size, view, 1, { x: 800, y: 1200 }), { x: -400, y: -1050, z: 1 })
  assert.deepEqual(locatePoint(size, view, 1, { x: -120, y: 3000 }), { x: 0, y: -2100, z: 1 })
  assert.deepEqual(locatePoint(size, view, 0.4, { x: 120, y: 0 }), { x: 80, y: 0, z: 0.4 })
})
