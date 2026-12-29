const CloudSync = (() => {
  const SESSION_KEY = 'bhp_cloud_session_v1';
  const SYNC_TIME_KEY = 'bhp_last_sync_at_v1';

  let cfg = {
    url: '',
    anonKey: '',
    session: null,
    lastSyncAt: ''
  };

  function init(options = {}) {
    cfg.url = String(options.url || '').replace(/\/+$/, '');
    cfg.anonKey = String(options.anonKey || '').trim();
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (saved && saved.access_token) cfg.session = saved;
      cfg.lastSyncAt = localStorage.getItem(SYNC_TIME_KEY) || '';
    } catch (_) {}
  }

  function saveSession(data) {
    cfg.session = data;
    try {
      if (data) localStorage.setItem(SESSION_KEY, JSON.stringify(data));
      else localStorage.removeItem(SESSION_KEY);
    } catch (_) {}
  }

  async function signIn(email, password) {
    const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.anonKey
      },
      body: JSON.stringify({ email: email.trim(), password })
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
    // Làm mới trước khi hết hạn 60 giây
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
    return Object.assign({
      'Content-Type': 'application/json',
      apikey: cfg.anonKey,
      Authorization: `Bearer ${cfg.session.access_token}`
    }, extra);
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

  function fromDbOrder(r) {
    return {
      id: r.id,
      code: r.code,
      date: r.date,
      customer: r.customer,
      phone: r.phone,
      total: Number(r.total) || 0,
      deposit: Number(r.deposit) || 0,
      status: r.status,
      note: r.note || '',
      items: Array.isArray(r.items) ? r.items : [],
      customItems: Array.isArray(r.custom_items) ? r.custom_items : [],
      updatedAt: r.updated_at,
      deletedAt: r.deleted_at || null
    };
  }

  function mergeOrders(localList = [], remoteList = []) {
    const map = new Map();
    for (const o of localList) {
      if (o && o.id) map.set(String(o.id), o);
    }
    for (const r of remoteList) {
      const key = String(r.id);
      const cur = map.get(key);
      const tLocal = Date.parse(cur?.updatedAt || cur?.createdAt || 0) || 0;
      const tRemote = Date.parse(r.updatedAt || 0) || 0;
      if (!cur || tRemote >= tLocal) {
        map.set(key, Object.assign({}, cur, r));
      }
    }
    // Giữ bản ghi có deletedAt trong map nếu cần đẩy ngược, nhưng trả về danh sách hiển thị đã lọc
    const allMerged = Array.from(map.values());
    const visible = allMerged
      .filter(o => !o.deletedAt)
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return { allMerged, visible };
  }

  async function syncOrdersAndProfile({ orders = [], profile = null }) {
    if (!cfg.url || !cfg.anonKey) throw new Error('Thiếu cấu hình Supabase URL/Anon Key');
    await refreshSessionIfNeeded();

    const shopId = cfg.session?.user?.id;
    if (!shopId) throw new Error('Không tìm thấy user ID, hãy đăng nhập lại');

    // 1. Đẩy hồ sơ cửa hàng nếu có
    if (profile && (profile.shop || profile.address || profile.phone)) {
      const profUpsert = await fetch(`${cfg.url}/rest/v1/shop_profiles?on_conflict=shop_id`, {
        method: 'POST',
        headers: headers({ Prefer: 'resolution=merge-duplicates,return=representation' }),
        body: JSON.stringify({
          shop_id: shopId,
          shop: profile.shop || '',
          address: profile.address || '',
          phone: profile.phone || '',
          updated_at: profile.updatedAt || new Date().toISOString()
        })
      });
      if (!profUpsert.ok) throw new Error('Lỗi đẩy thông tin cửa hàng');
    }

    // 2. Đẩy đơn hàng local lên (chia lô 100 đơn để tránh quá tải)
    for (let i = 0; i < orders.length; i += 100) {
      const batch = orders.slice(i, i + 100).map(o => toDbOrder(o, shopId));
      const pushRes = await fetch(`${cfg.url}/rest/v1/orders?on_conflict=shop_id,id`, {
        method: 'POST',
        headers: headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(batch)
      });
      if (!pushRes.ok) throw new Error('Lỗi đẩy đơn hàng lên Cloud');
    }

    // 3. Kéo toàn bộ đơn hàng của shop (bao gồm cả deleted_at để đồng bộ xóa)
    const pullRes = await fetch(`${cfg.url}/rest/v1/orders?select=*&order=updated_at.desc`, {
      headers: headers()
    });
    if (!pullRes.ok) throw new Error('Lỗi kéo đơn hàng từ Cloud');
    const remoteOrders = (await pullRes.json()).map(fromDbOrder);

    // 4. Kéo hồ sơ cửa hàng
    const profRes = await fetch(`${cfg.url}/rest/v1/shop_profiles?select=*&limit=1`, {
      headers: headers()
    });
    const profRows = profRes.ok ? await profRes.json() : [];
    const remoteProf = profRows[0] || null;

    const merged = mergeOrders(orders, remoteOrders);
    let finalProfile = profile;
    if (remoteProf) {
      const tLocal = Date.parse(profile?.updatedAt || 0) || 0;
      const tRemote = Date.parse(remoteProf.updated_at || 0) || 0;
      if (tRemote >= tLocal) {
        finalProfile = {
          shop: remoteProf.shop || '',
          address: remoteProf.address || '',
          phone: remoteProf.phone || '',
          updatedAt: remoteProf.updated_at
        };
      }
    }

    cfg.lastSyncAt = new Date().toISOString();
    try { localStorage.setItem(SYNC_TIME_KEY, cfg.lastSyncAt); } catch (_) {}

    return {
      orders: merged.visible,
      allMerged: merged.allMerged,
      profile: finalProfile,
      lastSyncAt: cfg.lastSyncAt
    };
  }

  return {
    init,
    signIn,
    signOut,
    syncOrdersAndProfile,
    isLoggedIn: () => !!cfg.session?.access_token,
    getEmail: () => cfg.session?.user?.email || '',
    getLastSyncAt: () => cfg.lastSyncAt
  };
})();
