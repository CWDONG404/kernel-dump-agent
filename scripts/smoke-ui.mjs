import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import electron from 'electron'

const output = resolve('release/verification')
await mkdir(output, { recursive: true })
const temp = await mkdtemp(join(tmpdir(), 'kda-ui-'))
const env = { ...process.env, APPDATA: temp, LOCALAPPDATA: temp, KDA_FIXTURE: temp }
env.KDA_ARCHIVE = process.argv.includes('--archive') ? '1' : '0'
delete env.KIMI_API_KEY
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
try {
  const code = await new Promise((ok, fail) => {
    const child = spawn(electron, [
      '--user-data-dir=' + temp, '--disable-gpu', '--force-device-scale-factor=2', '--disable-lcd-text', '--disable-background-networking',
      resolve('scripts/ui-runner.cjs')
    ], { env, stdio: 'inherit', windowsHide: true, timeout: 80_000 })
    child.once('error', fail)
    child.once('exit', (code) => ok(code ?? 1))
  })
  if (code !== 0) process.exitCode = 1
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
}
