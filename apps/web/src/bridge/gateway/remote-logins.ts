import type { GatewayWsUrlResult } from '@hermes/shared'

// Like electron/remote-logins.ts, scope chat sockets to one window and gateway.
// The renderer sees only a tab-local serial, never the gateway's native login id.
function key(url: string): string {
  try {
    const target = new URL(url)
    target.search = ''
    target.hash = ''
    return target.href.replace(/\/+$/, '')
  } catch {
    return url
  }
}

interface Slot {
  id?: string
  ended?: boolean
  signingOut?: boolean
}

export class RemoteLogins {
  private readonly slots = new Map<string, Slot>()
  private readonly listeners = new Set<(id: string) => void>()
  private serial = 0

  subscribe(callback: (id: string) => void): () => void {
    this.listeners.add(callback)
    return () => {
      this.listeners.delete(callback)
    }
  }

  private current(target: string): Slot {
    const slot = this.slots.get(target) ?? {}
    this.slots.set(target, slot)
    return slot
  }

  dial(url: string, wsUrl: string): GatewayWsUrlResult {
    const slot = this.current(key(url))
    if (slot.ended) {
      return { ok: false, needsOauthLogin: true, error: 'Remote sign-in required' }
    }
    slot.id ??= String(++this.serial)
    return { ok: true, wsUrl: `${wsUrl}&desktop_login=${slot.id}` }
  }

  beginSignIn(url: string): () => void {
    const target = key(url)
    const previous = this.current(target)
    if (previous.signingOut) throw new Error('Sign-out in progress')
    return () => {
      // Ignore a late popup poll after paste-back or sign-out took its place.
      if (this.slots.get(target) !== previous) return
      this.slots.set(target, {})
      this.closeChats(previous)
    }
  }

  beginSignOut(url?: string): () => void {
    const pending: Slot[] = []
    for (const target of url ? [key(url)] : [...this.slots.keys()]) {
      const previous = this.current(target)
      const next = { ended: true, signingOut: true }
      this.slots.set(target, next)
      pending.push(next)
      this.closeChats(previous)
    }
    // Failed cleanup keeps the Sign out button available, not the old dial.
    return () => {
      for (const slot of pending) slot.signingOut = false
    }
  }

  private closeChats({ id }: Slot): void {
    if (!id) return
    for (const listener of [...this.listeners]) {
      try {
        listener(id)
      } catch {
        // A renderer callback must not prevent cookie cleanup.
      }
    }
  }
}
