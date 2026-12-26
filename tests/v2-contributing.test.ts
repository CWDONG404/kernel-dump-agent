import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'

const runtimePath = '../scripts/check-electron-runtime.mjs'
const nativePath = '../scripts/native-toolchain.mjs'
const source = (name: string) => readFileSync(resolve(name), 'utf8')

function fixture(t: TestContext) {
  const temp = resolve('.tmp')
  mkdirSync(temp, { recursive: true })
  assert.ok(lstatSync(temp).isDirectory() && realpathSync.native(temp).toLowerCase() === temp.toLowerCase())
  const root = mkdtempSync(join(temp, 'contributing-'))
  t.after(() => {
    assert.ok(dirname(root) === temp && realpathSync.native(root).toLowerCase() === root.toLowerCase())
    rmSync(root, { recursive: true })
  })
  return root
}

function put(path: string, data: string | Buffer = 'fixture') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

test('桌面入口在耗时操作前显式检查 Electron，纯源码验证不要求安装运行时', () => {
  const { scripts } = JSON.parse(source('package.json'))
  for (const name of ['dev', 'dist', 'dist:app', 'test:legacy', 'test:desktop', 'test:ui', 'test:package', 'verify']) {
    assert.match(scripts[name], /^npm run check:runtime && /, name)
  }
  for (const name of ['build', 'check', 'typecheck', 'test', 'check:runtime']) {
    assert.doesNotMatch(scripts[name], /runtime:install|install-electron|npm run check:runtime/)
  }
  assert.match(scripts['runtime:install'], /^install-electron && npm run check:runtime$/)
  assert.match(scripts['check:native'], /-CheckOnly$/)
})

test('区分未装依赖、未安装运行时、损坏和非 x64 的 Electron，检查不执行任何二进制文件', async (t) => {
  const { checkRuntime } = await import(runtimePath)
  const root = fixture(t)
  const module = join(root, 'node_modules/electron')
  const dist = join(module, 'dist')
  put(join(root, 'package.json'), JSON.stringify({ devDependencies: { electron: '45.1.2' } }))
  const check = () => checkRuntime(root, 'win32', 'x64')
  assert.throws(check, /npm ci/)
  put(join(module, 'package.json'), JSON.stringify({ version: '45.0.0' }))
  assert.throws(check, /npm ci/)
  put(join(module, 'package.json'), JSON.stringify({ version: '45.1.2' }))
  assert.throws(check, /npm run runtime:install/)
  put(join(module, 'path.txt'), 'electron.exe')
  put(join(dist, 'version'), 'v45.1.2')
  assert.throws(check, /npm run runtime:install/)
  const header = Buffer.alloc(512)
  header.write('MZ')
  header.writeUInt32LE(128, 60)
  header.write('PE\0\0', 128)
  header.writeUInt16LE(0xaa64, 132)
  put(join(dist, 'electron.exe'), header)
  put(join(dist, 'resources/default_app.asar'))
  put(join(dist, 'resources.pak'))
  put(join(dist, 'icudtl.dat'))
  assert.throws(check, /x64/)
  header.writeUInt16LE(0x8664, 132)
  put(join(dist, 'electron.exe'), header)
  assert.equal(check(), '45.1.2')
  assert.throws(() => checkRuntime(root, 'win32', 'ia32'), /x64/)
  put(join(dist, 'version'), '45.1.0')
  assert.throws(check, /runtime:install/)
  put(join(dist, 'version'), '45.1.2')
  put(join(module, 'path.txt'), 'unrelated.exe')
  assert.throws(check, /runtime:install/)
  put(join(module, 'path.txt'), 'electron.exe')
  put(join(dist, 'resources.pak'), '')
  assert.throws(check, /npm ci/)
})

test('模拟只有 npm 包的干净目录，离线预检提前退出并指出安装命令，不启动 Electron', (t) => {
  const root = fixture(t)
  const script = join(root, 'scripts/check-electron-runtime.mjs')
  put(script, source('scripts/check-electron-runtime.mjs'))
  put(join(root, 'package.json'), JSON.stringify({ devDependencies: { electron: '45.1.2' } }))
  put(join(root, 'node_modules/electron/package.json'), JSON.stringify({ version: '45.1.2', main: 'index.cjs' }))
  put(join(root, 'node_modules/electron/index.cjs'), 'process.exit(77)')
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['SystemRoot', 'WINDIR']) if (process.env[name]) env[name] = process.env[name]
  const run = spawnSync(process.execPath, [script], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000
  })
  assert.ifError(run.error)
  assert.equal(run.status, 1)
  assert.equal(run.stdout, '')
  if (process.platform === 'win32' && process.arch === 'x64')
    assert.match(run.stderr, /45\.1\.2.*npm run runtime:install/)
  else assert.match(run.stderr, /Windows x64/)
  assert.ok(!run.stderr.includes(root))
})

test('开发态默认独立保存案件与模型设置，安装版沿用原目录，显式隔离目录优先', async () => {
  const { profileDirectory } = await import('../src/main/v2/profile')
  const root = resolve('.tmp/profile-example')
  assert.equal(profileDirectory(true, root, ''), join(root, 'KernelDumpAgentV2'))
  assert.equal(profileDirectory(false, root), join(root, 'KernelDumpAgentV2-Dev'))
  for (const installed of [true, false]) {
    assert.equal(profileDirectory(installed, root, join(root, 'fixture')), join(root, 'fixture'))
  }
  assert.match(source('src/main/v2/index.ts'), /privateRoot\(profileDirectory\(/)
})

test('V1 验收拥有独立三份输出和入口，V2 的 out 保持与安装归档一致', () => {
  const config = source('electron.legacy.config.ts')
  for (const leaf of ['main', 'preload', 'renderer'])
    assert.ok(config.includes("outDir: resolve(__dirname, '.tmp/legacy-out/" + leaf + "')"), leaf)
  assert.match(
    source('scripts/ui-runner.cjs'),
    /resources\/app\.asar\/out\/main\/index\.js'\) : '\.tmp\/legacy-out\/main\/index\.js'/
  )
  assert.equal(JSON.parse(source('package.json')).main, 'out/main/index.js')
})

test('同一 VS 实例须同时包含 v143、MSBuild 和 x64 工具，不拼接残缺安装，SDK 选可用最高版本', async (t) => {
  const { selectToolchain } = await import(nativePath)
  const root = fixture(t)
  const sdk = join(root, 'SDK')
  const newest = { installationPath: join(root, 'new'), installationVersion: '18.1.1.1' }
  const older = { installationPath: join(root, 'old'), installationVersion: '17.14.1.1' }
  const entries = [newest, older]
  const select = () => selectToolchain(entries, sdk)
  const tools = (base: string, version: string) => {
    const dir = join(base, 'VC/Tools/MSVC', version)
    for (const file of ['cl.exe', 'link.exe']) put(join(dir, 'bin/Hostx64/x64', file))
    put(join(dir, 'include/vector'))
    put(join(dir, 'lib/x64/libcmt.lib'))
    return join(dir, 'bin/Hostx64/x64/dumpbin.exe')
  }
  assert.throws(select, /MSBuild/)
  put(join(newest.installationPath, 'MSBuild/Current/Bin/MSBuild.exe'))
  put(tools(newest.installationPath, '14.50.35717'))
  const toolset = join(older.installationPath, 'MSBuild/Microsoft/VC/v170/Platforms/x64/PlatformToolsets/v143')
  put(join(toolset, 'Toolset.props'))
  put(join(toolset, 'Toolset.targets'))
  const dumpbin = tools(older.installationPath, '14.44.35207')
  assert.throws(select, /v143/)
  const msbuild = join(older.installationPath, 'MSBuild/Current/Bin/MSBuild.exe')
  put(msbuild)
  assert.throws(select, /v143/)
  put(dumpbin)
  put(tools(older.installationPath, '14.39.33130'))
  put(tools(older.installationPath, '14.50.35717'))
  put(join(sdk, 'Include/10.0.26100.0/um/Windows.h'))
  assert.throws(select, /Windows SDK/)
  const version = ['10', '0', '22621', '0'].join('.')
  for (const file of ['um/Windows.h', 'shared/sdkddkver.h', 'ucrt/stdio.h']) put(join(sdk, 'Include', version, file))
  for (const file of ['um/x64/kernel32.lib', 'um/x64/ole32.lib', 'ucrt/x64/ucrt.lib'])
    put(join(sdk, 'Lib', version, file))
  const result = select()
  assert.equal(result.msbuild, msbuild)
  assert.equal(result.dumpbin, dumpbin)
  assert.equal(result.cl, join(dirname(dumpbin), 'cl.exe'))
  assert.equal(result.link, join(dirname(dumpbin), 'link.exe'))
  assert.equal(result.toolsVersion, '14.44.35207')
  assert.equal(result.sdkVersion, version)
})

test('原生预检与还原有明确先后，离线标志传给还原，编译和依赖检查沿用所选实例', () => {
  const build = source('scripts/build-native.ps1')
  const check = build.indexOf('native-toolchain.mjs')
  const stop = build.indexOf('if ($CheckOnly)')
  assert.ok(check > 0 && stop > check && stop < build.indexOf('restore-dbgeng.ps1'))
  assert.match(build, /-Offline:\$Offline/)
  assert.match(build, /\/p:VCToolsVersion=/)
  assert.match(build, /\/p:WindowsTargetPlatformVersion=/)
  assert.match(build, /-Dumpbin \$tools\.dumpbin/)
  for (const file of [
    'scripts/build-native.ps1',
    'scripts/check-native-dependencies.ps1',
    'scripts/v2-native-fixture.mjs'
  ]) {
    assert.ok(!source(file).includes('-latest'), file)
  }
})
