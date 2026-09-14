const path = require('node:path')
const Fastify = require('fastify')
const fastifyStatic = require('@fastify/static')
const { nanoid } = require('nanoid')
const { TTL_SECONDS, createMemoryCache } = require('./cache')

function buildApp({ db, cache, generateCode = () => nanoid(6), memoryCache = createMemoryCache() }) {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'production' })

  app.register(fastifyStatic, {
    root: path.join(__dirname, '..', 'public'),
  })

  // @fastify/static's wildcard route can't resolve the bare "/" index file
  // when a parametric route (`/:code`) is also registered at the same level,
  // so serve the dashboard's index.html via an explicit route instead.
  app.get('/', (req, reply) => reply.sendFile('index.html'))

  const getRedirect = db.prepare('SELECT target_url FROM redirects WHERE code = ?')
  const insertRedirect = db.prepare(
    'INSERT INTO redirects (code, target_url, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)'
  )
  const getRecent = db.prepare(
    'SELECT code, target_url, created_at FROM redirects ORDER BY created_at DESC, rowid DESC LIMIT 10'
  )

  app.get('/:code', async (req, reply) => {
    const { code } = req.params
    let target = memoryCache.get(code)

    if (!target) {
      target = await cache.get(code)
      if (target) memoryCache.set(code, target)
    }

    if (!target) {
      const row = getRedirect.get(code)
      if (!row) return reply.code(404).send()
      target = row.target_url
      await cache.set(code, target, 'EX', TTL_SECONDS)
      memoryCache.set(code, target)
    }

    return reply.redirect(target, 302)
  })

  app.get('/healthz', async () => ({ ok: true }))

  app.post(
    '/api/shorten',
    {
      schema: {
        body: {
          type: 'object',
          required: ['url'],
          properties: { url: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      let target
      try {
        target = new URL(req.body.url)
      } catch {
        return reply.code(400).send({ error: 'invalid url' })
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        return reply.code(400).send({ error: 'invalid url' })
      }

      const MAX_ATTEMPTS = 5
      let code
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const candidate = generateCode()
        try {
          insertRedirect.run(candidate, target.href)
          code = candidate
          break
        } catch (err) {
          if (err.code && err.code.startsWith('SQLITE_CONSTRAINT')) continue
          throw err
        }
      }
      if (!code) return reply.code(500).send({ error: 'could not generate unique code' })

      await cache.set(code, target.href, 'EX', TTL_SECONDS)
      memoryCache.set(code, target.href)

      const shortUrl = `${req.protocol}://${req.host}/${code}`
      return reply.code(201).send({ code, shortUrl })
    }
  )

  app.get('/api/recent', async () => ({ items: getRecent.all() }))

  return app
}

module.exports = { buildApp }
