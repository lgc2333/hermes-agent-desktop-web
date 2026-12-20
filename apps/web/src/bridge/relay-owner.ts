// 同源标签页共用连接注册表，也共用一个仅供 bot_relay 区分发布者的随机 ID。
// 不复用网关 install_id、连接 ID 或凭证。存储不可用时沿用上游无 ID 的回退。
const key = 'hermes-web.relay-owner.v1'

function readOrCreate(): string {
  const saved = window.localStorage.getItem(key)
  if (saved && /^[0-9a-f]{32}$/.test(saved)) return saved

  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  window.localStorage.setItem(key, id)
  return id
}

export async function relayOwnerId(): Promise<string> {
  try {
    // 避免多个标签页首次同时打开时各自注册不同的发布者。
    return navigator.locks
      ? await navigator.locks.request(key, readOrCreate)
      : readOrCreate()
  } catch {
    return ''
  }
}
