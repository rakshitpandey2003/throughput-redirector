const cluster = require('node:cluster')
const os = require('node:os')
const { createDb } = require('./db')
const { createCache } = require('./cache')
const { buildApp } = require('./server')

const PORT = process.env.PORT || 3000

if (cluster.isPrimary) {
  const workers = os.availableParallelism()
  for (let i = 0; i < workers; i++) cluster.fork()

  cluster.on('exit', (worker, code, signal) => {
    console.error(`worker ${worker.process.pid} died (${signal || code}), restarting`)
    cluster.fork()
  })
} else {
  const db = createDb()
  const cache = createCache()
  const app = buildApp({ db, cache })

  app.listen({ port: PORT, host: '0.0.0.0' }).catch((err) => {
    app.log.error(err)
    process.exit(1)
  })
}
