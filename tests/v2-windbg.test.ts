import assert from 'node:assert/strict'
import test from 'node:test'
import { windbgChecks } from '../src/shared/v2/windbg'
import { exerciseOpen } from '../src/main/v2/replay'

test('外部核对清单以停止参数为准，保留切换上下文前后的栈', () => {
  const open = {
    ...exerciseOpen('A'),
    code: 0x7e,
    args: ['0xc0000005', '0x120000', '0xffff820000000120', '0xffff820000000990']
  }
  const base = ['.bugcheck', 'lm', 'kv']
  const queries = () => windbgChecks(open).map((c) => c.query)
  for (const code of [0x7e, 0x1000007e]) {
    open.code = code
    assert.deepEqual(queries(), [...base, '.exr ' + open.args[2], '.cxr ' + open.args[3], 'kv'])
  }
  open.code = 0x3b
  assert.deepEqual(queries(), [...base, '.cxr ' + open.args[2], 'kv'])
  open.code = 0x9f
  open.args[0] = '0x0000000000000004'
  assert.deepEqual(queries(), [...base, '!thread ' + open.args[2]])
  open.args[0] = '0x3'
  assert.deepEqual(queries(), [...base, '!irp ' + open.args[3], '!devstack ' + open.args[1]])
  open.args[1] = '0x0'
  assert.deepEqual(queries(), [...base, '!irp ' + open.args[3]])
  open.args[0] = '0x5'
  assert.deepEqual(queries(), base)
})
test('异常指针、哨兵、缺参数和夹带文本均不能进入外部清单', () => {
  const open = { ...exerciseOpen('C'), code: 0x7e, symbolPath: 'NEVER_INCLUDE', args: [] as string[] }
  const base = windbgChecks()
  for (const value of [
    '',
    '0x00000000',
    '0xFFFFffffffffFFFF',
    '0x1000000000000',
    '0x1; arbitrary',
    '0x1\nnext',
    '0x10000000000000000',
    'bad'
  ]) {
    open.args = [value, value, value, value]
    assert.deepEqual(windbgChecks(open), base)
  }
  open.args = []
  assert.deepEqual(windbgChecks(open), base)
})
