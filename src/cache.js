const Redis = require('ioredis')

const TTL_SECONDS = 3600

function createCache(url = process.env.REDIS_URL || 'redis://127.0.0.1:6379') {
  return new Redis(url)
}

// Per-worker, in-process LRU sitting in front of Redis: avoids a network
// round-trip entirely for codes this worker has already resolved recently,
// which is the dominant case under real (and benchmark) traffic.
function createMemoryCache(maxEntries = 5000, ttlMs = TTL_SECONDS * 1000) {
  const store = new Map()

  return {
    get(key) {
      const entry = store.get(key)
      if (!entry) return undefined
      if (Date.now() > entry.expiresAt) {
        store.delete(key)
        return undefined
      }
      store.delete(key)
      store.set(key, entry) // refresh recency
      return entry.value
    },
    set(key, value) {
      if (store.size >= maxEntries) {
        store.delete(store.keys().next().value) // evict least-recently-used
      }
      store.set(key, { value, expiresAt: Date.now() + ttlMs })
    },
  }
}

module.exports = { createCache, createMemoryCache, TTL_SECONDS }
