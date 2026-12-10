// Dev launcher: copies the fixtures to build/demo and opens them in a VS Code window that loads this extension.
import { cpSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const demo = path.join(root, 'build', 'demo')
const mac = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
cpSync(path.join(root, 'test', 'fixtures'), demo, { recursive: true })
const args = ['--new-window', `--extensionDevelopmentPath=${path.join(root, 'vscodehost')}`, demo, path.join(demo, 'chart.mls')]
const bin = existsSync(mac) ? mac : 'code'
spawn(bin, args, { stdio: 'inherit' })
