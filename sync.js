/**
 * sync.js — Module đồng bộ 1 chiều cho BÁN HÀNG PRO Mobile (iOS) -> Supabase
 * Không đồng bộ ngược xuống bản Web.
 */
const CloudSync = (() => {
  const SESSION_KEY = 'bhp_mobile_cloud_session_v1';
  const SYNC_TIME_KEY = 'bhp_mobile_last_sync_at_v1';
  const QUEUE_KEY = 'bhp_mobile_sync_queue_v1';

  let cfg = {
    url: '',
    anonKey: '',
    session: null,
    lastSyncAt: '',
    pendingIds: []
  };

  function init(options = {}) {
    cfg.url = String(options.url || '').replace(/\/+$/, '');
    cfg.anonKey = String(options.anonKey || '').trim();
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (saved && saved.access_token) cfg.session = saved;
      cfg.lastSyncAt = localStorage.getItem(SYNC_TIME_KEY) || '';
      const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      cfg.pendingIds = Array.isArray(q) ? q : [];
    } catch (_) {}
  }

  function saveSession(data) {
    cfg.session = data;
    try {
      if (data) localStorage.setItem(SESSION_KEY, JSON.stringify(data));
      else localStorage.removeItem(SESSION_KEY);
    } catch (_) {}
  }

  function saveQueue() {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(Array.from(new Set(cfg.pendingIds))));
    } catch (_) {}
  }

  function markPending(orderIds = []) {
    for (const id of orderIds) {
      if (id) cfg.pendingIds.push(String(id));
    }
    cfg.pendingIds = Array.from(new Set(cfg.pendingIds));
    saveQueue();
  }

  async function signIn(email, password) {
    if (!cfg.url || !cfg.anonKey) throw new Error('Thiếu cấu hình Supabase URL/Anon Key');
    const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.anonKey
      },
      body: JSON.stringify({ email: String(email || '').trim(), password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error_description || data.msg || 'Đăng nhập thất bại');
    saveSession(data);
    return data;
  }

  function signOut() {
    saveSession(null);
  }

  async function refreshSessionIfNeeded() {
    if (!cfg.session?.expires_at || !cfg.session?.refresh_token) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (cfg.session.expires_at - nowSec > 60) return;

    const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.anonKey
      },
      body: JSON.stringify({ refresh_token: cfg.session.refresh_token })
    });
    const data = await res.json();
    if (res.ok && data.access_token) {
      saveSession(data);
    }
  }

  function headers(extra = {}) {
    if (!cfg.session?.access_token) throw new Error('Chưa đăng nhập Cloud');
    return Object.assign(
      {
        'Content-Type': 'application/json',
        apikey: cfg.anonKey,
        Authorization: `Bearer ${cfg.session.access_token}`
      },
      extra
    );
  }

  function toDbOrder(o, shopId) {
    return {
      id: String(o.id),
      shop_id: shopId,
      code: String(o.code || ''),
      date: String(o.date || ''),
      customer: String(o.customer || ''),
      phone: String(o.phone || ''),
      total: Number(o.total) || 0,
      deposit: Number(o.deposit) || 0,
      status: String(o.status || 'Chưa thanh toán'),
      note: String(o.note || ''),
      items: Array.isArray(o.items) ? o.items : [],
      custom_items: Array.isArray(o.customItems) ? o.customItems : [],
      updated_at: o.updatedAt || o.createdAt || new Date().toISOString(),
      deleted_at: o.deletedAt || null
    };
  }

  /**
   * Đẩy thông tin cửa hàng + đơn hàng từ điện thoại lên Supabase.
   * Hỗ trợ truyền `orderIds` để chỉ đẩy các đơn vừa tạo/sửa; nếu bỏ trống sẽ đẩy toàn bộ.
   */
  async function pushMobileData({ orders = [], profile = null, orderIds = null }) {
    if (!cfg.url || !cfg.anonKey) throw new Error('Thiếu cấu hình Supabase URL/Anon Key');
    await refreshSessionIfNeeded();

    const shopId = cfg.session?.user?.id;
    if (!shopId) throw new Error('Không tìm thấy user ID, hãy đăng nhập lại');

    // 1. Đẩy hồ sơ cửa hàng
    if (profile && (profile.shop || profile.address || profile.phone)) {
      const profRes = await fetch(`${cfg.url}/rest/v1/shop_profiles?on_conflict=shop_id`, {
        method: 'POST',
        headers: headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({
          shop_id: shopId,
          shop: String(profile.shop || ''),
          address: String(profile.address || ''),
          phone: String(profile.phone || ''),
          updated_at: profile.updatedAt || new Date().toISOString()
        })
      });
      if (!profRes.ok) throw new Error('Lỗi đẩy thông tin cửa hàng');
    }

    // 2. Xác định danh sách đơn cần đẩy (gộp cả hàng đợi offline nếu có)
    const targetIds = Array.isArray(orderIds) && orderIds.length
      ? new Set([...orderIds.map(String), ...cfg.pendingIds])
      : null;

    const toPush = targetIds
      ? orders.filter(o => targetIds.has(String(o.id)))
      : orders;

    let pushedCount = 0;
    for (let i = 0; i < toPush.length; i += 100) {
      const batch = toPush.slice(i, i + 100).map(o => toDbOrder(o, shopId));
      const res = await fetch(`${cfg.url}/rest/v1/orders?on_conflict=shop_id,id`, {
        method: 'POST',
        headers: headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(batch)
      });
      if (!res.ok) throw new Error('Lỗi đẩy đơn hàng lên Cloud');
      pushedCount += batch.length;
    }

    // Xóa các ID đã đẩy thành công khỏi hàng đợi
    if (targetIds) {
      const pushedSet = new Set(toPush.map(o => String(o.id)));
      cfg.pendingIds = cfg.pendingIds.filter(id => !pushedSet.has(id));
      saveQueue();
    } else {
      cfg.pendingIds = [];
      saveQueue();
    }

    cfg.lastSyncAt = new Date().toISOString();
    try { localStorage.setItem(SYNC_TIME_KEY, cfg.lastSyncAt); } catch (_) {}

    return {
      pushedCount,
      pendingCount: cfg.pendingIds.length,
      lastSyncAt: cfg.lastSyncAt
    };
  }

  return {
    init,
    signIn,
    signOut,
    markPending,
    pushMobileData,
    isLoggedIn: () => !!cfg.session?.access_token,
    getEmail: () => cfg.session?.user?.email || '',
    getPendingCount: () => cfg.pendingIds.length,
    getLastSyncAt: () => cfg.lastSyncAt
  };
})();