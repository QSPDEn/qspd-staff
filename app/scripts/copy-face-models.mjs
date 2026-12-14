// Copies only the face models the kiosk needs from the npm package into public/face-models/
// (served from our own site; nothing is fetched from a third-party CDN at run time).
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'node_modules', '@vladmandic', 'human', 'models')
const dst = join(root, 'public', 'face-models')
const models = ['blazeface', 'facemesh', 'faceres', 'antispoof', 'liveness']

mkdirSync(dst, { recursive: true })
for (const m of models) {
  for (const ext of ['json', 'bin']) {
    const file = `${m}.${ext}`
    if (!existsSync(join(src, file))) throw new Error(`missing model file ${file}`)
    copyFileSync(join(src, file), join(dst, file))
  }
}
console.log(`face models copied: ${models.join(', ')}`)
