import { execFile } from 'node:child_process'
import { lstat, mkdtemp, open, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { hashFile, inspect } from '../../src/main/v2/files'
import { checkDirectories, localPath, readAt, sameFile } from '../../src/main/v2/symbol-source/identity'
import { LabError, manifestSchema, sha, type Manifest, type Options } from './schema'

// 这里只加载项目现有的无宿主数据构造器，不加载用户清单提供的模块。
async function generate(directory:string):Promise<Manifest> {
  const basic = '../fixture-dump.mjs'
  const power = '../v2-native-fixture.mjs'
  const {fixtureDump}: {fixtureDump(opts?:{conflict?:boolean; noOwner?:boolean}):Buffer} = await import(basic)
  const {powerFixture}: {powerFixture(mode:string):Buffer} = await import(power)
  const samples:Manifest['samples'] = []
  async function add(data:Buffer, expected: Pick<Manifest['samples'][number], 'code'|'requires'|'withhold'|'site'|'subtype'>,
    followup:Manifest['samples'][number]['followup']=[]) {
    const id = 'C00' + (samples.length + 1)
    const file = id + '.dmp'
    await writeFile(join(directory, file), data, {flag:'wx', mode:0o600})
    samples.push({id, file, sha256:sha(data), root:{kind:'unknown'}, followup, ...expected})
  }
  await add(fixtureDump(), {code:'0x7E', site:'ExampleIO.sys', withhold:false,
    requires:['hash','open','modules','fault','unique-ip','context-match']})
  await add(fixtureDump({conflict:true}), {code:'0x7E', withhold:true,
    requires:['hash','open','modules','fault','context-conflict']})
  await add(fixtureDump({noOwner:true}), {code:'0x7E', withhold:true,
    requires:['hash','open','modules','fault','unmapped-ip']})
  await add(powerFixture('power'), {code:'0x9F', subtype:3, withhold:true,
    requires:['hash','open','modules','power-irp']})
  await add(powerFixture('pnp'), {code:'0x9F', subtype:4, withhold:true,
    requires:['hash','open','modules','power-holder']},['holder-thread'])
  // C005 保留原来的持锁线程目标。C006 只改合成模板的 dispatcher 类型，故意构造同址反例。
  const mismatch=powerFixture('pnp')
  if(mismatch[0x17800]!==6)throw new LabError('合成线程模板不匹配，未创建类型反例。')
  mismatch[0x17800]=3
  await add(mismatch, {code:'0x9F', subtype:4, withhold:true,
    requires:['hash','open','modules','power-holder']},['parameter-thread-match','parameter-thread-only'])
  return manifestSchema.parse({schema:1,revision:2,samples})
}

// Node 的盘符路径也可能指向映射网络盘。先检查盘符及逐段属性，再让 Node 打开文件。
// PowerShell 固定脚本不接收动态代码。路径只作为单个环境变量传递，不继承用户设置或 Key。
async function fixedDisk(path:string) {
  if (process.platform !== 'win32') throw new LabError('清单实验仅支持 Windows 本机固定磁盘。')
  const system = process.env.SystemRoot
  if (!system || !/^[A-Z]:\\/i.test(system)) throw new LabError('无法确认本机 Windows 目录。')
  const script = [
    "$ErrorActionPreference='Stop'",
    '$path=$env:KDA_INPUT',
    '$p=[IO.Path]::GetPathRoot($path)',
    'if ([IO.DriveInfo]::new($p).DriveType -ne [IO.DriveType]::Fixed) { exit 1 }',
    'foreach ($part in $path.Substring($p.Length).Split([char]92)) {',
    '$p=[IO.Path]::Combine($p,$part)',
    'if (([int][IO.File]::GetAttributes($p)) -band 0x441400) { exit 2 }',
    '}',
    "Write-Output 'fixed'"
  ].join('\n')
  const exe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const {stdout} = await promisify(execFile)(exe, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], {
    env:{SystemRoot:system, WINDIR:system, KDA_INPUT:path}, windowsHide:true, timeout:10_000, maxBuffer:16*1024
  })
  if (stdout.trim() !== 'fixed') throw new LabError('请使用本机固定磁盘的常规文件。')
}

export async function scratchDirectory() {
  const root = localPath(tmpdir())
  await fixedDisk(root)
  await checkDirectories(root)
  return mkdtemp(join(root,'kda-lab-'))
}

async function regular(path:string) {
  await checkDirectories(dirname(path))
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new LabError('不得使用链接或非常规文件。')
}
export async function readManifest(input:string):Promise<Manifest> {
  try {
    const path = localPath(input)
    if (!/\.json$/i.test(path)) throw new Error()
    await fixedDisk(path)
    await regular(path)
    const handle = await open(path,'r')
    try {
      await sameFile(handle,path)
      const {size,mtimeMs} = await handle.stat()
      if (!size || size > 512 * 1024) throw new Error()
      const raw = await readAt(handle,0,size)
      await sameFile(handle,path)
      const end = await handle.stat()
      if (size !== end.size || mtimeMs !== end.mtimeMs) throw new Error()
      return manifestSchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)))
    } finally { await handle.close() }
  } catch { throw new LabError('无法核验清单。请检查固定磁盘、常规文件、UTF-8 JSON、字段、标签与重复样本。') }
}

/** 所有输入在首次触达引擎前校验，清单完全隔离于调查逻辑。 */
export async function dataset(options:Options, temp:string, signal:AbortSignal) {
  const generated = options.mode === 'generated'
  const root = generated ? temp : dirname(options.path)
  const manifest = generated ? await generate(root) : await readManifest(options.path)
  const records = []
  for (const label of manifest.samples) {
    signal.throwIfAborted()
    try {
      const path = localPath(join(root,label.file))
      if (dirname(path) !== root) throw new Error()
      if (!generated) await fixedDisk(path)
      await regular(path)
      const identity = await inspect(path)
      if (await hashFile(identity,signal) !== label.sha256) throw new Error()
      records.push({label, identity})
    } catch {
      signal.throwIfAborted()
      throw new LabError(label.id + ' 未通过路径、文件头或 SHA-256 核验。未开始分析。')
    }
  }
  const fingerprint = sha(JSON.stringify([manifest.schema,manifest.revision,manifest.samples.map(({file,...sample})=>sample)]))
  return {records, revision:manifest.revision, fingerprint}
}
