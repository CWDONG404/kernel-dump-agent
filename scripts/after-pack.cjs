const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } = require('node:fs/promises')
const { join, resolve } = require('node:path')

const runtimeFiles = ['dump-engine.exe', 'dbgeng.dll', 'dbgcore.dll', 'dbghelp.dll', 'dbgmodel.dll']
const developmentOnly = ['msdia140.dll', 'symsrv.dll']
const license = 'LICENSE-Microsoft-Windows-SDK.rtf'
const manifest = 'dbgeng-runtime.json'

async function updateRuntime(resources, project) {
  const native = join(resources, 'native')
  const source = join(project, 'resources', 'native')
  assert.ok((await lstat(native)).isDirectory(), '打包目录中的 native 必须是普通目录')
  assert.notEqual(await realpath(native), await realpath(source), '禁止修改开发用调试引擎')
  const raw = await readFile(join(source, manifest))
  const built = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  assert.deepEqual([...built.files].sort(), [...runtimeFiles, ...developmentOnly].sort())
  assert.equal(built.architecture, 'x64')
  assert.match(built.workerSha256, /^[a-f0-9]{64}$/i)

  // 只处理已生成的应用副本。即使打包器使用硬链接，也不能改写开发清单。
  for (const name of developmentOnly) await rm(join(native, name), { force: true })
  assert.deepEqual((await readdir(native)).sort(), [...runtimeFiles, license, manifest].sort())
  for (const name of [...runtimeFiles, license, manifest]) {
    const target = join(native, name)
    assert.ok((await lstat(target)).isFile(), '不允许调试组件链接或目录 ' + name)
    const file = await readFile(target)
    assert.ok(file.length && file.equals(await readFile(join(source, name))), '打包副本与构建结果不符 ' + name)
    if (name === 'dump-engine.exe') {
      assert.equal(createHash('sha256').update(file).digest('hex').toUpperCase(), built.workerSha256.toUpperCase())
    }
  }
  const release = {
    package: built.package,
    version: built.version,
    sha256: built.sha256,
    architecture: built.architecture,
    workerSha256: built.workerSha256,
    files: runtimeFiles
  }
  const temporary = join(native, manifest + '.' + randomUUID() + '.tmp')
  await writeFile(temporary, JSON.stringify(release, null, 2) + '\n', { flag: 'wx' })
  await rename(temporary, join(native, manifest))
  assert.ok(raw.equals(await readFile(join(source, manifest))), '开发用依赖清单发生变化')
}

module.exports = async function afterPack({ appOutDir, packager }) {
  const resources = join(appOutDir, 'resources')
  const project = resolve(packager.projectDir)
  const pkg = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'))
  assert.ok((await lstat(resources)).isDirectory(), '应用资源路径必须是普通目录')
  assert.notEqual(await realpath(resources), await realpath(join(project, 'resources')))
  await rm(join(resources, 'default_app.asar'), { force: true })
  if (pkg.build.appId === 'com.cwdong404.kerneldumpagent.v2') await updateRuntime(resources, project)
  const licenses = join(resources, 'licenses')
  await mkdir(licenses, { recursive: true })
  assert.ok((await lstat(licenses)).isDirectory(), '许可路径必须是普通目录')
  for (const name of ['lucide-react', 'react', 'react-dom', 'scheduler', 'zod']) {
    const path = join(project, 'node_modules', name, 'LICENSE')
    await writeFile(join(licenses, name + '.txt'), await readFile(path))
  }
}
