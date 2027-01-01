// Packs the package, installs the archive into an empty project and uses it from both module
// systems and from TypeScript. Tests run on the source; this one runs on what a customer gets.
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const project = await mkdtemp(join(tmpdir(), 'ayzeo-node-'))

const received = []
const server = createServer((request, response) => {
  let body = ''
  request.on('data', (chunk) => (body += chunk))
  request.on('end', () => {
    if (request.method === 'POST') received.push(...JSON.parse(body).events)
    response.writeHead(request.method === 'POST' ? 202 : 404).end('{}')
  })
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const endpoint = `http://127.0.0.1:${server.address().port}`

// Sends one hit and then leaves: the event has to arrive although nobody calls shutdown().
const use = `
const http = require('node:http')
const ayzeo = ayzeoHttp({ key: 'k', endpoint: process.env.ENDPOINT })
for (const other of [ayzeoExpress, ayzeoNext, createClient]) {
  if (typeof other !== 'function') throw new Error('export missing')
}
const site = http.createServer((req, res) => { ayzeo(req, res); res.end('ok') })
site.listen(0, '127.0.0.1', () => {
  const headers = { 'user-agent': 'GPTBot', host: SYSTEM + '.test', connection: 'close' }
  http.get({ port: site.address().port, host: '127.0.0.1', headers }, (res) => {
    res.resume()
    site.close()
  })
})
`
const names = {
  '@ayzeo/node': 'createClient',
  '@ayzeo/node/express': 'ayzeoExpress',
  '@ayzeo/node/http': 'ayzeoHttp',
  '@ayzeo/node/next': 'ayzeoNext',
}
const lines = (template) => Object.entries(names).map(template).join('\n')

try {
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', project], {
    cwd: root,
  })
  // The build prints its own lines before the JSON, and npm 12 answers with an object.
  const answer = JSON.parse(stdout.slice(stdout.search(/^[[{]/m)))
  const [packed] = Array.isArray(answer) ? answer : Object.values(answer)
  const unexpected = packed.files
    .map((file) => file.path)
    .filter(
      (path) =>
        !/^(dist\/[a-z]+\.(js|d\.ts)|package\.json|(README|CHANGELOG)\.md|LICENSE)$/.test(path),
    )
  if (unexpected.length > 0) throw new Error(`Unexpected files: ${unexpected.join(', ')}`)

  await writeFile(join(project, 'package.json'), '{ "private": true }')
  await run(
    'npm',
    ['install', '--offline', '--no-audit', '--no-fund', join(project, packed.filename)],
    {
      cwd: project,
    },
  )
  await writeFile(
    join(project, 'use.cjs'),
    `const SYSTEM = 'cjs'\n${lines(([path, name]) => `const { ${name} } = require('${path}')`)}\n${use}`,
  )
  await writeFile(
    join(project, 'use.mjs'),
    `import { createRequire } from 'node:module'\n${lines(([path, name]) => `import { ${name} } from '${path}'`)}\nconst require = createRequire(import.meta.url)\nconst SYSTEM = 'esm'\n${use}`,
  )
  // No Node.js types in this project on purpose: the declarations must not need them.
  const typed = `${lines(([path, name]) => `import { ${name} } from '${path}'`)}
const client = createClient({ key: 'k', debug: (message) => void message.length })
const done: Promise<void> = client.shutdown(1)
const all = [ayzeoExpress, ayzeoHttp, ayzeoNext].map((create) => create({ key: undefined }).flush())
// @ts-expect-error the key is required
createClient({})
export { all, done }
`
  await writeFile(join(project, 'types.cts'), typed)
  await writeFile(join(project, 'types.mts'), typed)

  const env = { ...process.env, ENDPOINT: endpoint }
  const tsc = join(root, 'node_modules/typescript/bin/tsc')
  await Promise.all([
    run(process.execPath, ['use.cjs'], { cwd: project, env, timeout: 20_000 }),
    run(process.execPath, ['use.mjs'], { cwd: project, env, timeout: 20_000 }),
    run(
      process.execPath,
      [tsc, '--noEmit', '--strict', '--module', 'nodenext', 'types.cts', 'types.mts'],
      { cwd: project },
    ),
  ])
  const hosts = received.map((event) => `${event.host} ${event.status}`).sort()
  if (hosts.join() !== 'cjs.test 200,esm.test 200') throw new Error(`Received: ${hosts.join()}`)
  console.log(`${packed.filename} works from CommonJS, ES modules and TypeScript.`)
} catch (error) {
  console.error('The check failed.', error.stdout || '', error.stderr || '', error)
  process.exitCode = 1
} finally {
  server.close()
  await rm(project, { recursive: true, force: true })
}
