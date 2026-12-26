// 仅查看本项目锁定的运行时。不要 import 'electron'，加载入口可能启动下载。
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const text = (file) => readFileSync(file, 'utf8')
function present(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  return stat?.isFile() && stat.size > 0
}

function windowsX64(file) {
  // 安装器只看版本、文件名和存在性。额外检查 PE 机器类型，避免误用同版本 ARM64 或 x86 包。
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(64)
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.toString('ascii', 0, 2) !== 'MZ') return false
    const offset = header.readUInt32LE(60)
    return (
      readSync(fd, header, 0, 6, offset) === 6 &&
      header.readUInt32LE(0) === 0x00004550 &&
      header.readUInt16LE(4) === 0x8664
    )
  } finally {
    closeSync(fd)
  }
}

export function checkRuntime(root, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') throw Error('桌面开发与分发请使用 Windows x64 和 x64 Node.js。')
  const pkg = join(root, 'node_modules', 'electron')
  const dist = join(pkg, 'dist')
  let version
  try {
    version = JSON.parse(text(join(root, 'package.json'))).devDependencies.electron
    if (!version || JSON.parse(text(join(pkg, 'package.json'))).version !== version) throw Error()
  } catch {
    throw Error('Electron 依赖缺少或版本不符。请先运行 npm ci，再运行 npm run runtime:install。')
  }
  const exe = join(dist, 'electron.exe')
  try {
    if (
      text(join(pkg, 'path.txt')) !== 'electron.exe' ||
      text(join(dist, 'version')).replace(/^v/, '') !== version ||
      !present(exe)
    )
      throw Error()
  } catch {
    throw Error('缺少项目要求的 Electron ' + version + ' 运行时。请运行 npm run runtime:install。')
  }
  try {
    if (
      !windowsX64(exe) ||
      !['icudtl.dat', 'resources.pak', 'resources/default_app.asar'].every((name) => present(join(dist, name)))
    )
      throw Error()
  } catch {
    throw Error('Electron 并非可用的 Windows x64 运行时。请核对架构，重新运行 npm ci 和 npm run runtime:install。')
  }
  return version
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  try {
    if (process.env.ELECTRON_EXEC_PATH || process.env.ELECTRON_OVERRIDE_DIST_PATH) {
      throw Error('请取消 ELECTRON_EXEC_PATH 和 ELECTRON_OVERRIDE_DIST_PATH 覆盖，使用项目指定的 Electron。')
    }
    const version = checkRuntime(dirname(dirname(script)))
    console.log('Electron ' + version + ' · Windows x64 · 本地运行时预检通过')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
