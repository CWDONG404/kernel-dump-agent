import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { sha } from '../scripts/eval-lab/schema'
import { assets, project } from '../scripts/v2-eval/material'
import { prepareSymbols } from '../scripts/v2-prepare-symbols'
import { openLocalFile, sameFile } from '../src/main/v2/symbol-source/identity'
import { symbolHttp } from '../src/main/v2/symbol-source/network'

const [pe, pdb] = assets
const destination = (root: string, [name, id]: (typeof assets)[number]) =>
  join(root, '.tmp', 'v2-public-22621', name, id, name)
const urls = [
  'https://msdl.microsoft.com/download/symbols/ntoskrnl.exe/C90790D61047000/ntoskrnl.exe',
  'https://msdl.microsoft.com/download/symbols/ntkrnlmp.pdb/EE6818EBC82F1F08BA8EBB2FD12196C01/ntkrnlmp.pdb'
]
const blob = 'https://vsblobprodscussu5shard65.blob.core.windows.net/b-' + 'a'.repeat(32) +
  '/' + 'a'.repeat(66) + '.blob?sv=1&sr=b&sp=r&se=soon&sig=SYNTHETIC_TEST'
const allow = ['--allow-ms']

function response(statusCode: number, data?: Buffer, location?: string): IncomingMessage {
  return Object.assign(Readable.from(data ? [data] : []), {
    statusCode, complete: true, headers: { 'content-length': String(data?.length ?? 0), location }
  }) as unknown as IncomingMessage
}

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'kda-public-material-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const log: string[] = []
  return { root, log, run: (args: string[], signal?: AbortSignal) =>
    prepareSymbols(args, { root, log: line => log.push(line), signal }) }
}

test('缺少材料时默认只读。重复授权、额外路径、URL 和其他开关均拒绝，无目录副作用', async t => {
  const network = t.mock.method(symbolHttp, 'get', () => { throw new Error('禁止联网') })
  const { root, log, run } = await temp(t)
  assert.equal(await run([]), 1)
  assert.ok(log.some(s => s.includes('缺少 ntkrnlmp.pdb')))
  assert.ok(log.some(s => s.includes('缺少 ntoskrnl.exe')))
  assert.equal(await run(['--help']), 0)
  for (const args of [['--allow-ms', '--allow-ms'], ['--allow-ms', root], ['--allow-ms', '--help'],
    ['--cache', root], ['--allow-ms', urls[0]!], ['--allow-ms=true'], ['--online']]) {
    assert.equal(await run(args), 2)
  }
  assert.equal(await run(allow, AbortSignal.abort()), 130)
  assert.equal(network.mock.callCount(), 0)
  assert.deepEqual(await readdir(root), [])
})

test('先查完本地两份材料再决定是否联网。已有第二份错误时不取第一份，不覆盖或删除', async t => {
  const network = t.mock.method(symbolHttp, 'get', () => { throw new Error('禁止联网') })
  const { root, log, run } = await temp(t)
  const path = destination(root, pdb)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, 'unrelated')
  assert.equal(await run(allow), 1)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(await readFile(path, 'utf8'), 'unrelated')
  assert.match(log.join('\n'), /SHA-256 不符/)
  assert.ok(!log.join('\n').includes(root))
})

test('拒绝缓存目录联接与多重硬链接，保留不属于脚本的内容', async t => {
  const network = t.mock.method(symbolHttp, 'get', () => { throw new Error('禁止联网') })
  const { root, run } = await temp(t)
  const other = join(root, 'other')
  await mkdir(other)
  await mkdir(join(root, '.tmp'))
  const target = join(root, '.tmp', 'v2-public-22621')
  try {
    await symlink(other, target, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('运行环境禁止创建目录联接，改测同名非目录项，硬链接仍独立验证。')
    await writeFile(target, 'not-a-directory')
  }
  assert.equal(await run(allow), 1)
  assert.deepEqual(await readdir(other), [])
  const second = await temp(t)
  const path = destination(second.root, pe)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, 'synthetic')
  await link(path, join(second.root, 'copy'))
  assert.equal(await second.run(allow), 1)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(await readFile(path, 'utf8'), 'synthetic')
})

test('模拟服务仅收到允许的键。下载前披露两条路径，未知域、二次重定向和等长伪内容均不发布', async t => {
  const { root, log, run } = await temp(t)
  const requests: string[] = []
  const pending = [
    response(302, undefined, 'https://example.invalid/?sig=PRIVATE_TEST'),
    response(302, undefined, blob), response(302, undefined, blob),
    response(200, Buffer.alloc(11_986_256))
  ]
  let announced = false
  t.mock.method(symbolHttp, 'get', async (url: string) => {
    if (!requests.length) announced = urls.every(value => log.includes(value))
    requests.push(url)
    return pending.shift()!
  })
  for (let i = 0; i < 3; i++) {
    assert.equal(await run(allow), 1)
    assert.deepEqual(await readdir(dirname(destination(root, pe))), [])
  }
  assert.equal(announced, true)
  assert.deepEqual(requests, [urls[0], urls[0], blob, urls[0]])
  assert.match(log.join('\n'), /SHA-256 不符/)
  assert.doesNotMatch(log.join('\n'), /PRIVATE_TEST|SYNTHETIC_TEST|example\.invalid/)
})

// 成功路径仅在开发者已有这两份固定的公开原件时运行。只读核验原件，所有写操作都进入临时工作区。
async function fixture(asset: (typeof assets)[number]) {
  const path = destination(project, asset)
  const file = await openLocalFile(path, asset === pe ? 'kernel' : 'pdb').catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (!file) return
  try {
    assert.equal((await file.stat()).size, asset === pe ? 11_986_256 : 12_619_776)
    const data = await file.readFile()
    await sameFile(file, path)
    assert.equal(sha(data), asset[2])
    return data
  } finally {
    await file.close()
  }
}

test('模拟微软正常响应，独占发布固定两份、离线复核、增量补齐，并识别中途同内容替换', async t => {
  const requests: string[] = []
  const { root, run, log } = await temp(t)
  const exe = await fixture(pe)
  const symbols = await fixture(pdb)
  if (!exe || !symbols) return t.skip('此项需要本地已核验的两份公开材料，未自动下载')
  const imagePath = destination(root, pe)
  const pdbPath = destination(root, pdb)
  let change = false
  t.mock.method(symbolHttp, 'get', async (url: string) => {
    requests.push(url)
    if (url === urls[0]) return response(302, undefined, blob)
    if (url === blob) return response(200, exe)
    if (url !== urls[1]) throw new Error('未知地址')
    if (change) {
      await rename(imagePath, imagePath + '.old')
      await writeFile(imagePath, exe, { flag: 'wx' })
    }
    return response(200, symbols)
  })
  assert.equal(await run(allow), 0, log.join('\n'))
  assert.equal(sha(await readFile(imagePath)), pe[2])
  assert.equal(sha(await readFile(pdbPath)), pdb[2])
  assert.equal(await run([]), 0)
  assert.equal(await run(allow), 0)
  assert.deepEqual(requests, [urls[0], blob, urls[1]])
  await rename(pdbPath, pdbPath + '.old')
  assert.equal(await run(allow), 0)
  assert.deepEqual(requests, [urls[0], blob, urls[1], urls[1]])
  await rename(pdbPath, pdbPath + '.second')
  change = true
  assert.equal(await run(allow), 1)
  assert.match(log.at(-1)!, /发生变化/)
  assert.doesNotMatch(log.join('\n'), /SYNTHETIC_TEST/)
})
