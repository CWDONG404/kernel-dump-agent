import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'

const git = (...args) => execFileSync('git', args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true })
const split = buffer => buffer.toString('utf8').split('\0').filter(Boolean)
const index = split(git('ls-files', '--stage', '-z'))
if (!index.length) throw new Error('请在已跟踪源码的 Git 工作区运行检查')
const dirty = new Set(split(git('diff', '--name-only', '-z')))
const issues = new Set()
const knownKey = process.env.KIMI_API_KEY?.trim()
const seen = new Set()
function checkBlob(path, id) {
  const pair = id + '\0' + path
  if (seen.has(pair)) return
  seen.add(pair)
  check(path, git('cat-file', 'blob', id))
}
const issue = (path, what) => issues.add(path + ' · ' + what)
// 工作台会产生符号日志、请求收据、临时 SQLite 页和可独立打开的 HTML。
// 即使手工 git add -f，仍检查索引中实际待提交的对象。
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
function check(path, data) {
  if (caseArtifact.test(path)) return issue(path, '禁止提交案件材料或本地运行缓存')
  if (knownKey && knownKey.length >= 8 && data.includes(knownKey)) issue(path, '包含本地模型凭据')
  if (denyPath.test(path)) return issue(path, '禁止提交诊断数据、私有配置和本地产物')
  if (data.length > 3 * 1024 * 1024) issue(path, '单文件超出检查范围')
  if (/^docs\/images\/(?:overview|evidence|review|loop|welcome|joint|power|legacy)\.png$/.test(path)) {
    if (data.length < 20 || !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return issue(path, '截图格式有误')
    let pos = 8
    while (pos + 12 <= data.length) {
      const chunk = data.toString('ascii', pos + 4, pos + 8)
      if (/^(?:tEXt|iTXt|zTXt|eXIf|tIME)$/.test(chunk)) issue(path, '截图含文本或 EXIF 元数据')
      pos += data.readUInt32BE(pos) + 12
    }
    if (pos !== data.length) issue(path, '截图尾部存在额外数据')
    return
  }
  if (data.includes(0)) return issue(path, '需要人工检查的二进制文件')
  let text = data.toString('utf8')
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
if (process.argv.includes('--history')) {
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
  console.log('检查通过 · Git 索引 ' + index.length + ' 个文件，另核对已跟踪文件的工作区改动。截图内容需人工复查。')
}
