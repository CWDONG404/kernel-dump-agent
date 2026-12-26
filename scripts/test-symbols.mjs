// 仅 --online 可联网，且只在没有第三方模块的公开版本合成样本上打开微软符号服务。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { windowsFixture } from './fixture-dump.mjs'

const dir = resolve('.tmp/public-check')
const symbolCache = resolve(dir,'cache')
await mkdir(symbolCache,{recursive:true})
const executable = process.argv.includes('--archive')
  ? resolve(process.env.KDA_PACKAGE_PATH || 'release/win-unpacked','resources/native/dump-engine.exe') : resolve('resources/native/dump-engine.exe')
const env = { TEMP: dir, TMP: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir }
for (const name of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec']) {
  if (process.env[name]) env[name] = process.env[name]
}

async function run(mode,online=false) {
  if (online && mode!=='symbols') throw Error('只允许对不带测试驱动的公开样例联网')
  const dumpPath=resolve(dir,'sample-'+mode+'.dmp')
  await writeFile(dumpPath,windowsFixture(mode))
  const input={ type:'analyze.start',dumpPath,symbolCache,
    symbolServer:online?'https://msdl.microsoft.com/download/symbols':'' }
  const response=spawnSync(executable,[],{env,cwd:dir,windowsHide:true,timeout:90_000,
    input:JSON.stringify(input)+'\n',encoding:'utf8'})
  if(response.error)throw response.error
  assert.equal(response.status,0)
  const events=response.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line))
  assert.equal(events.find(e=>e.command==='KernelSymbols')?.output.trim(),'Kernel symbols loaded',
    '符号库未命中。需要先用 --online 为这个合成版本准备微软的公开内核符号。')
  if(!online)assert.ok(!events.some(e=>e.message?.includes('从微软补充')))
  const power=events.find(e=>e.command==='PowerRequest')
  if(mode==='power'){
    assert.match(power?.output,/^PowerDeviceImage=ExampleIO\.sys$/m)
    assert.match(power?.output,/^PowerMinor=2$/m)
  }else assert.equal(power,undefined)
  console.log(mode,online?'允许补符号':'仅本机缓存',power?'已定位请求经过的设备层':'未提名设备驱动')
}

if(process.argv.includes('--online'))await run('symbols',true)
for(const mode of ['symbols','power','invalid-slot','other-request','wrong-image'])await run(mode)
