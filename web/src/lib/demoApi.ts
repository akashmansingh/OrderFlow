/**
 * In-browser simulated OrderFlow backend used when VITE_DEMO_MODE=true.
 * Lets the frontend deploy statically (Vercel / Cloudflare Pages / GitHub Pages)
 * with no running server required.
 */

interface DemoEvent {
  id: string
  name: string
  starts_at: string
  capacity: number
  available: number
}

interface DemoReservation {
  id: string
  event_id: string
  customer_id: string
  quantity: number
  status: 'held' | 'confirmed' | 'cancelled' | 'expired'
  created_at: string
  expires_at: string
  traceparent: string
  owner: string
}

export interface DemoResponse {
  status: number
  data: unknown
  traceparent?: string
}

const HOLD_MS = 10 * 60 * 1000
const SETTLE_MS = 1800

const uuid = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
      })

const hex = (len: number) =>
  Array.from({ length: len }, () => Math.floor(Math.random() * 16).toString(16)).join('')

const makeTraceparent = () => `00-${hex(32)}-${hex(16)}-01`

const makeToken = (email: string) => {
  const encode = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: email,
    email,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.demo`
}

export function createDemoSession() {
  const email = 'demo@orderflow.app'
  return { email, token: makeToken(email) }
}

const userFromToken = (authHeader?: string): string | null => {
  if (!authHeader?.startsWith('Bearer ')) return null
  const parts = authHeader.slice(7).split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
    return typeof payload?.sub === 'string' ? payload.sub : null
  } catch {
    return null
  }
}

const users = new Map<string, string>()
const events = new Map<string, DemoEvent>()
const reservations = new Map<string, DemoReservation>()
const idempotency = new Map<string, DemoResponse>()

function seedEvents() {
  if (events.size > 0) return
  const day = 86_400_000
  const seeds: Array<[string, number, number]> = [
    ['Midnight Jazz Cellar', 4, 30],
    ['Coldplay Live 2026', 11, 50],
    ['Taylor Swift | The Eras Tour', 18, 20],
  ]
  for (const [name, daysAhead, capacity] of seeds) {
    const id = uuid()
    events.set(id, {
      id,
      name,
      starts_at: new Date(Date.now() + daysAhead * day).toISOString(),
      capacity,
      available: capacity,
    })
  }
}

seedEvents()

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function handleDemoRequest(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<DemoResponse> {
  // Small simulated network latency so spinners and trace timings feel realistic.
  await delay(60 + Math.floor(Math.random() * 80))

  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>

  if (method === 'POST' && path === '/v1/auth/register') {
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : ''
    const password = typeof b.password === 'string' ? b.password : ''
    if (!email || !password) return { status: 400, data: { error: 'email and password are required' } }
    if (users.has(email)) return { status: 409, data: { error: 'email already registered' } }
    users.set(email, password)
    return { status: 201, data: { id: uuid(), email } }
  }

  if (method === 'POST' && path === '/v1/auth/login') {
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : ''
    const password = typeof b.password === 'string' ? b.password : ''
    if (!email || users.get(email) !== password) {
      return { status: 401, data: { error: 'invalid credentials' } }
    }
    return {
      status: 200,
      data: { access_token: makeToken(email), token_type: 'Bearer', expires_in: 3600 },
      traceparent: makeTraceparent(),
    }
  }

  const user = userFromToken(headers.Authorization)
  if (!user) return { status: 401, data: { error: 'missing or invalid bearer token' } }

  if (method === 'GET' && path === '/v1/events') {
    return { status: 200, data: [...events.values()] }
  }

  if (method === 'POST' && path === '/v1/events') {
    const name = typeof b.name === 'string' ? b.name.trim() : ''
    const startsAt = typeof b.starts_at === 'string' ? b.starts_at : new Date(Date.now() + 7 * 86_400_000).toISOString()
    const capacity = Number(b.capacity)
    if (!name || !(capacity > 0)) return { status: 400, data: { error: 'name, starts_at and capacity are required' } }
    const ev: DemoEvent = { id: uuid(), name, starts_at: startsAt, capacity, available: capacity }
    events.set(ev.id, ev)
    return { status: 201, data: ev, traceparent: makeTraceparent() }
  }

  let match = /^\/v1\/events\/([^/]+)$/.exec(path)
  if (match && method === 'GET') {
    const ev = events.get(match[1])
    return ev ? { status: 200, data: ev } : { status: 404, data: { error: 'event not found' } }
  }

  match = /^\/v1\/events\/([^/]+)\/reservations$/.exec(path)
  if (match && method === 'POST') {
    const key = headers['Idempotency-Key']
    if (!key) return { status: 400, data: { error: 'Idempotency-Key header is required' } }
    const replay = idempotency.get(`${user}:${key}`)
    if (replay) return replay

    const ev = events.get(match[1])
    if (!ev) return { status: 404, data: { error: 'event not found' } }
    const quantity = Number(b.quantity)
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return { status: 400, data: { error: 'quantity must be between 1 and 10' } }
    }
    if (quantity > ev.available) {
      return { status: 409, data: { error: 'insufficient inventory' } }
    }

    ev.available -= quantity
    const now = Date.now()
    const r: DemoReservation = {
      id: uuid(),
      event_id: ev.id,
      customer_id: user,
      quantity,
      status: 'held',
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + HOLD_MS).toISOString(),
      traceparent: makeTraceparent(),
      owner: user,
    }
    reservations.set(r.id, r)

    setTimeout(() => {
      if (r.status === 'held') {
        r.status = 'expired'
        ev.available += r.quantity
      }
    }, HOLD_MS)

    const response: DemoResponse = { status: 201, data: { ...r }, traceparent: r.traceparent }
    idempotency.set(`${user}:${key}`, response)
    return response
  }

  match = /^\/v1\/reservations\/([^/]+)\/(?:pay|payment)$/.exec(path)
  if (match && method === 'POST') {
    const r = reservations.get(match[1])
    if (!r || r.owner !== user) return { status: 404, data: { error: 'reservation not found' } }
    if (r.status === 'confirmed') return { status: 200, data: { ...r }, traceparent: r.traceparent }
    if (r.status !== 'held') return { status: 409, data: { error: 'reservation is not held' } }

    const tp = makeTraceparent()
    setTimeout(() => {
      if (r.status === 'held') {
        r.status = 'confirmed'
      }
    }, SETTLE_MS)
    return { status: 200, data: { ...r }, traceparent: tp }
  }

  match = /^\/v1\/reservations\/([^/]+)$/.exec(path)
  if (match && method === 'GET') {
    const r = reservations.get(match[1])
    return r && r.owner === user
      ? { status: 200, data: { ...r }, traceparent: r.traceparent }
      : { status: 404, data: { error: 'reservation not found' } }
  }

  return { status: 404, data: { error: 'not found' } }
}
