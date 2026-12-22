const { mkdir, readFile, writeFile, rm } = require('node:fs/promises')
const { join } = require('node:path')

module.exports = async function afterPack({ appOutDir, packager }) {
  const resources = join(appOutDir, 'resources')
  await rm(join(resources, 'default_app.asar'), { force: true })
  const licenses = join(resources, 'licenses')
  await mkdir(licenses, { recursive: true })
  for (const name of ['lucide-react', 'react', 'react-dom', 'scheduler', 'zod']) {
    const path = join(packager.projectDir, 'node_modules', name, 'LICENSE')
    await writeFile(join(licenses, name + '.txt'), await readFile(path))
  }
}
