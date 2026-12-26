import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const file = (path) => statSync(path, { throwIfNoEntry: false })?.isFile()
function installed(root, pattern) {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return []
  return readdirSync(root)
    .filter((name) => pattern.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
}

function selectSdk(root) {
  const files = ['um/Windows.h', 'shared/sdkddkver.h', 'ucrt/stdio.h']
  const libs = ['um/x64/kernel32.lib', 'um/x64/ole32.lib', 'ucrt/x64/ucrt.lib']
  for (const version of installed(join(root, 'Include'), /^10\.0\.\d+\.\d+$/)) {
    if (
      files.every((name) => file(join(root, 'Include', version, name))) &&
      libs.every((name) => file(join(root, 'Lib', version, name)))
    )
      return version
  }
  throw Error('缺少可用的 Windows SDK 10.0 x64 头文件或库，请通过 Visual Studio Installer 安装 Windows 11 SDK。')
}

// vswhere -sort 提供从新到旧的实例。不能把别的实例的默认编译器与本实例 MSBuild 拼接。
export function selectToolchain(instances, sdkRoot) {
  let foundMSBuild = false
  for (const { installationPath: root, installationVersion } of instances) {
    const major = Number(installationVersion?.split('.')[0])
    if (!root || !Number.isInteger(major) || major < 17) continue
    const msbuild = join(root, 'MSBuild/Current/Bin/MSBuild.exe')
    if (!file(msbuild)) continue
    foundMSBuild = true
    const platform = join(root, 'MSBuild/Microsoft/VC', 'v' + major + '0', 'Platforms/x64/PlatformToolsets/v143')
    if (!['Toolset.props', 'Toolset.targets'].every((name) => file(join(platform, name)))) continue
    const tools = join(root, 'VC/Tools/MSVC')
    // v143 对应 14.3x / 14.4x，14.50 的默认工具不能代替项目指定的工具集。
    for (const toolsVersion of installed(tools, /^14\.[34]\d\.\d+$/)) {
      const base = join(tools, toolsVersion)
      const bin = join(base, 'bin/Hostx64/x64')
      const cl = join(bin, 'cl.exe')
      const link = join(bin, 'link.exe')
      const dumpbin = join(bin, 'dumpbin.exe')
      if (![cl, link, dumpbin, join(base, 'include/vector'), join(base, 'lib/x64/libcmt.lib')].every(file)) continue
      return {
        msbuild,
        cl,
        link,
        dumpbin,
        toolsVersion,
        installationVersion,
        sdkVersion: sdkRoot === undefined ? undefined : selectSdk(sdkRoot)
      }
    }
  }
  if (!foundMSBuild) throw Error('未找到 VS 2022 或更新版本的 MSBuild，请安装 Visual Studio Build Tools。')
  throw Error(
    '未找到同一实例的 MSBuild、MSVC v143 和 x64 工具。请在 Visual Studio Installer 中安装 MSVC v143 x64/x86 Build Tools。'
  )
}

export function resolveNativeToolchain(sdkRoot) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('请在 Windows x64 使用 x64 Node.js。')
  const installer = process.env['ProgramFiles(x86)']
  const finder = installer && join(installer, 'Microsoft Visual Studio/Installer/vswhere.exe')
  if (!finder || !file(finder)) throw Error('未找到 vswhere.exe，请安装 Visual Studio Build Tools。')
  const env = {}
  for (const name of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'TEMP', 'TMP']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const output = execFileSync(
    finder,
    ['-products', '*', '-requires', 'Microsoft.Component.MSBuild', '-sort', '-format', 'json', '-utf8'],
    { env, encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: 'pipe' }
  )
  return selectToolchain(JSON.parse(output.trimStart()), sdkRoot)
}

if (process.argv[1] && !relative(fileURLToPath(import.meta.url), process.argv[1])) {
  try {
    if (process.argv[2] !== '--json' || process.argv.length > 4) throw Error('请运行 npm run check:native。')
    console.log(JSON.stringify(resolveNativeToolchain(process.argv[3])))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
