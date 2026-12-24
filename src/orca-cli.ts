// Runs the `orca` command that ships with the Orca this plugin runs in.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

export type RunOrca = (args: string[]) => Promise<any>

function findOrca(env = process.env, execPath = process.execPath): string {
  const [contents] = /^.*?\.app\/Contents/.exec(execPath) ?? []
  const folders = [
    contents ? join(contents, 'Resources', 'bin') : join(dirname(execPath), 'resources', 'bin'),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin')] : []),
    ...(env.PATH ?? '').split(delimiter).filter(Boolean)
  ]
  const names = process.platform === 'win32' ? ['orca.exe'] : ['orca', 'orca-ide']
  return folders.flatMap((folder) => names.map((name) => join(folder, name))).find((path) => existsSync(path)) ?? 'orca'
}

export function orcaCli(): RunOrca {
  const orca = findOrca()
  return (args) => new Promise((resolve, reject) => {
    execFile(orca, [...args, '--json'], { timeout: 15_000, windowsHide: true, maxBuffer: 8 << 20 }, (_error, stdout) => {
      try {
        const answer = JSON.parse(stdout.slice(stdout.indexOf('{')))
        if (answer.ok) resolve(answer.result)
        else reject(new Error(String(answer.error?.code ?? 'orca refused')))
      } catch { reject(new Error('orca did not answer')) }
    })
  })
}
