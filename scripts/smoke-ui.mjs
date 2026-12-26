import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import electron from 'electron'
import { fixtureDump, legacyFixture, windowsFixture } from './fixture-dump.mjs'

const output = resolve('release/verification')
await mkdir(output, { recursive: true })
const temp = await mkdtemp(join(tmpdir(), 'kda-ui-'))
const env = { APPDATA: temp, LOCALAPPDATA: temp, USERPROFILE: temp, HOME: temp, TEMP: temp, TMP: temp, KDA_FIXTURE: temp }
for (const name of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'KDA_PACKAGE_PATH', 'KDA_TEST_ROUNDS']) {
  if (process.env[name]) env[name] = process.env[name]
}
env.KDA_ARCHIVE = process.argv.includes('--archive') ? '1' : '0'
try {
  for (const [name,flags] of [['matched',{}],['conflict',{conflict:true}],['missing',{noOwner:true}]]) {
    await writeFile(join(temp,name+'.dmp'),fixtureDump(flags))
  }
  await writeFile(join(temp,'legacy-example.html'),legacyFixture())
  if (process.argv.includes('--symbols')) {
    await writeFile(join(temp,'power.dmp'),windowsFixture('power'))
    await cp(resolve('.tmp/public-check/cache'),join(temp,'symbol-fixture'),{recursive:true})
  }
  const code = await new Promise((ok, fail) => {
    const child = spawn(electron, [
      '--user-data-dir=' + temp, '--disable-gpu', '--force-device-scale-factor=2', '--disable-lcd-text', '--disable-background-networking',
      resolve('scripts/ui-runner.cjs')
    ], { env, stdio: 'inherit', windowsHide: true, timeout: 110_000 })
    child.once('error', fail)
    child.once('exit', (code) => ok(code ?? 1))
  })
  if (code !== 0) process.exitCode = 1
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
}
