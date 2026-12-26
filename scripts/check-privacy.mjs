import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, inflateSync } from 'node:zlib'

// 精确字节比对是额外的本机操作。常规检查不读取凭据，也不向 Git 传递密钥。
export function comparisonKey(approved, env = process.env) {
  if (approved !== true) return
  const value = env.KIMI_API_KEY?.trim()
  if (!value || value.length < 8) throw Error('未提供有效的本机 Kimi 凭据，无法执行明确请求的比对。')
  return value
}

// 工作台会产生符号日志、请求收据、临时 SQLite 页和可独立打开的 HTML。
// 即使手工 git add -f，仍检查索引中实际待提交的对象。
const exportedFile = /(?:^|\/)(?:KDA-[^/]*-report[^/]*\.html|model-profile-v2\.json[^/]*)$|\.sys(?:\.|$)/i
const caseArtifact = /(?:^|\/)(?:\.workbench|\.tmp|\.local|\.electron-cache|\.npm-cache|case-data|private-symbols|model-receipts)(?:\/|$)|\.(?:sqlite3?|db)(?:-wal|-shm|-journal)$|\.(?:har|case|trace|kda|asar|blockmap|dmpx|v2-report\.html)$|\.(?:dmp|mdmp|pdb)\./i
const denyPath = /(?:^|\/)(?:\.env[^/]*|\.npmrc|(?:settings|session|credentials|auth|secrets?|dbgeng-runtime)\.json|kernel-report-[^/]+\.(?:html|json)$|(?:sessions|symbols|exports|coverage|node_modules|release|out|\.native-cache)\/)|\.(?:[m]?dmp|dump|zip|rar|cab|7z|exe|dll|pdb|etl|log|key|pfx|pem|p12|sqlite3?|bak|nupkg|map|bin|db|rtf)$/i
const secretChecks = [
  ['私钥', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['访问密钥', /\b(?:gh[pousr]_[a-z0-9]{28,}|github_pat_[a-z0-9_]{40,}|sk-[a-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{24,})/i],
  ['明文授权', /(?:authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+[a-z0-9._+=/-]{16,}|(?:api[_-]?key|password|access[_-]?token|secret)\s*["']?\s*[:=]\s*["'][\w+/=.-]{16,}["'])/i],
  ['带用户凭据的 URL', /https?:\/\/[^\s:@/]+:[^\s@/]+@/i],
  ['本机用户目录', /(?:[a-z]:[\\/]+Users[\\/]+(?=[^\\/])|\/(?:home|Users)\/[\w.-]+\/)/i],
  ['局域网地址', /(?<![\w.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}(?![\w.])/],
  ['非示例邮箱', /[\w.+-]+@(?!(?:example\.(?:invalid|com|org)|users\.noreply\.github\.com)\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i]
]
// 文档截图必须是直出的单帧 RGB/RGBA PNG。拒绝全部附加块、隐藏尾部和额外压缩流。
// 结构校验不能辨认图上文字，仍需人工逐张审阅，且只能使用合成材料。
const screenshot = /^docs\/images\/(?:overview|evidence|review|loop|welcome|joint|power|legacy|v2-(?=[a-z0-9-]{1,54}\.png$)[a-z0-9]+(?:-[a-z0-9]+)*)\.png$/
const signature = Buffer.from('89504e470d0a1a0a', 'hex')
function safePng(data) {
  if (!data.subarray(0, 8).equals(signature)) return false
  const blocks = []
  let rowBytes = 0, rows = 0
  for (let pos = 8; pos + 12 <= data.length;) {
    const size = data.readUInt32BE(pos)
    const end = pos + 8 + size
    if (end + 4 > data.length || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) return false
    const tag = data.toString('latin1', pos + 4, pos + 8)
    const payload = data.subarray(pos + 8, end)
    if (pos === 8) {
      if (tag !== 'IHDR' || size !== 13) return false
      const width = payload.readUInt32BE(0)
      rows = payload.readUInt32BE(4)
      if (!width || !rows || width > 5120 || rows > 5120 || width * rows > 12_000_000) return false
      if (payload[8] !== 8 || ![2, 6].includes(payload[9]) || payload[10] || payload[11] || payload[12]) return false
      rowBytes = 1 + width * (payload[9] === 6 ? 4 : 3)
    } else if (tag === 'IDAT') {
      if (!size || blocks.length >= 4096) return false
      blocks.push(payload)
    } else if (tag === 'IEND' && !size && end + 4 === data.length && blocks.length) {
      const stream = Buffer.concat(blocks)
      try {
        const { buffer, engine } = inflateSync(stream, { info: true, maxOutputLength: rowBytes * rows })
        if (engine.bytesWritten !== stream.length || buffer.length !== rowBytes * rows) return false
        for (let offset = 0; offset < buffer.length; offset += rowBytes) if (buffer[offset] > 4) return false
        return true
      } catch { return false }
    } else return false
    pos = end + 4
  }
  return false
}

function review(path, data, knownKey, issue) {
  if (exportedFile.test(path) || caseArtifact.test(path)) return issue(path, '禁止提交案件材料或本地运行缓存')
  if (knownKey && knownKey.length >= 8 && (data.includes(knownKey) || path.includes(knownKey))) issue(path, '包含本地模型凭据')
  if (denyPath.test(path)) return issue(path, '禁止提交诊断数据、私有配置和本地产物')
  if (data.length > 3 * 1024 * 1024) return issue(path, '单文件超出检查范围')
  if (/\.png$/i.test(path)) {
    if (!screenshot.test(path) || !safePng(data)) issue(path, '截图路径、尺寸、格式或附加数据不符合文档要求')
    return
  }
  if (data.includes(0)) return issue(path, '需要人工检查的二进制文件')
  let text = data.toString('utf8')
  if (/^\s*<!doctype html>/i.test(text) && /<title>[^<]*内核崩溃调查报告<\/title>/i.test(text) && text.includes('Kernel Dump Agent')) {
    issue(path, '疑似更名的调查报告')
  }
  // 复制到缺陷系统的摘要仍可能包含版本、模块名和用户填写的复测备注。
  // 组合识别打印器的两行特征，允许前置说明、Markdown 引用和 Windows 换行。
  if (/^[\t \uFEFF>]*内核崩溃调查(?: v[^\r\n·]{1,36})? · /m.test(text) &&
    /^[\t \uFEFF>]*模块(?:名与)?别名 · (?:含|隐藏)系统与模块版本 · (?:含|隐藏)复测原文[\t ]*$/m.test(text)) {
    issue(path, '疑似粘贴的调查摘要')
  }
  // npm 命令横幅、附带的标准错误、多次追加和中途截断均可能使文件整体无法被 JSON.parse。
  // CLI 总是先打印来源、状态，再打印脱敏样本或完整判断。保留纯 JSON 路径对字段换序的支持。
  let localReport = /\{\s*"source"\s*:\s*"本机 DbgEng"\s*,\s*"status"\s*:\s*\[/.test(text) &&
    /"(?:findings|samples)"\s*:\s*\[/.test(text)
  if (/^\s*\{/.test(text)) {
    let value
    try { value = JSON.parse(text.trimStart()) } catch { /* 非 JSON 仍须执行下方的通用文本检查。 */ }
    if (value?.profile && 'nonce' in value && 'encryptedKey' in value) issue(path, '疑似更名的模型设置')
    if (value?.source === '本机 DbgEng' && Array.isArray(value.status)
      && (Array.isArray(value.findings) || Array.isArray(value.samples))) localReport = true
  }
  if (localReport) issue(path, '疑似本机命令行调查记录')
  if (path.startsWith('tests/')) {
    // 只放行用于模拟 Windows 文件系统的两个说明性目录名。
    text = text.replace(/[a-z]:[\\/]+Users[\\/]+(?:Alice|Fixture)\b/gi, 'FIXTURE')
  }
  if (path === 'package-lock.json') {
    // glob 7 的上游弃用说明内含维护者的公开联系地址。
    text = text.replace(/(by contacting )\w{1,4}@izs\.me\b/g, '$1[upstream]')
    for (const pkg of Object.values(JSON.parse(text).packages)) {
      if (pkg.resolved && !pkg.resolved.startsWith('https://registry.npmjs.org/')) issue(path, '依赖指向非官方地址')
    }
  }
  for (const [label, pattern] of secretChecks) {
    if (pattern.test(text)) issue(path, label)
  }
}

export function checkFile(path, data, knownKey) {
  const issues = []
  review(path, data, knownKey, (_, message) => issues.push(message))
  return issues
}

function scan(history, knownKey) {
  const env = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'ProgramFiles',
    'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const git = (...args) => execFileSync('git', args, { env, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: 'pipe' })
  const split = buffer => buffer.toString('utf8').split('\0').filter(Boolean)
  const index = split(git('ls-files', '--stage', '-z'))
  if (!index.length) throw new Error('请在已跟踪源码的 Git 工作区运行检查')
  const dirty = new Set(split(git('diff', '--name-only', '--no-ext-diff', '--no-textconv', '-z')))
  const issues = new Set()
  const seen = new Set()
  function issue(path, what) {
    const label = path.replace(/[\x00-\x1f\x7f]/g, '?')
    issues.add((knownKey ? label.replaceAll(knownKey, '[隐藏]') : label) + ' · ' + what)
  }
  function check(path, data) {
    for (const message of checkFile(path, data, knownKey)) issue(path, message)
  }
  function checkBlob(path, id) {
    const pair = id + '\0' + path
    if (seen.has(pair)) return
    seen.add(pair)
    check(path, git('cat-file', 'blob', id))
  }
  for (const row of index) {
    const [info, path, extra] = row.split('\t')
    const [mode, id, stage] = info.split(' ')
    if (!path || extra !== undefined || stage !== '0' || !['100644', '100755'].includes(mode)) {
      issue(path ?? '索引', '不接受链接、子模块或未合并文件')
      continue
    }
    checkBlob(path, id)
    if (dirty.has(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile()) check(path, readFileSync(path))
  }
  if (history) {
    const commits = git('rev-list', '--all').toString('utf8').trim().split(/\r?\n/).filter(Boolean)
    for (const sha of commits) {
      check('commit-' + sha.slice(0, 10), git('show', '--no-patch', '--format=%B', sha))
      for (const row of split(git('ls-tree', '-r', '-z', sha))) {
        const [info, path, extra] = row.split('\t')
        const [mode, kind, id] = info.split(' ')
        if (!path || extra !== undefined || !['100644', '100755'].includes(mode) || kind !== 'blob') {
          issue(path ?? '历史记录', '历史中含链接、子模块或异常文件名')
          continue
        }
        checkBlob(path, id)
      }
    }
    console.log('已扫描 ' + commits.length + ' 条可达提交的说明与文件，共 ' + seen.size + ' 个不同的文件版本（含索引）。')
  }
  if (issues.size) {
    for (const text of issues) console.error(text)
    process.exitCode = 1
  } else {
    console.log('检查通过 · Git 索引 ' + index.length + ' 个文件，另核对已跟踪文件的工作区改动。未扫描未跟踪文件。截图内容需人工复查。')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (new Set(args).size !== args.length || args.some(arg => !['--history', '--compare-kimi-key'].includes(arg))) {
    console.error('只支持可选的 --history 和 --compare-kimi-key，后者授权读取本机 Kimi 凭据，仅用于本地比对。')
    process.exitCode = 2
  } else {
    let key
    const compare = args.includes('--compare-kimi-key')
    try {
      key = comparisonKey(compare)
      scan(args.includes('--history'), key)
    }
    catch {
      console.error(compare && !key ? '未提供有效的本机 Kimi 凭据，无法执行明确请求的比对。'
        : '隐私检查未完成，请核实 Git 工作区、文件大小和格式。')
      process.exitCode = 1
    }
  }
}
