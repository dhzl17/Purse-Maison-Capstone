/**
 * CRM (Customer Relationship Management) page — connected to Supabase. Formerly "Client Assignment".
 *
 * Two views:
 *   Customers  one profile per buyer/consignor (customer_summary view, Module 31). Click a customer to open the
 *              profile: Overview, Wishlist, Orders, WhatsApp, Relationship, Tasks, Files and Activity.
 *   Inquiries  the client inquiries and sales-associate assignment from the old Client Assignment page,
 *              now with filters. New inquiries are matched to a customer profile by phone or email (database trigger).
 *
 * Wishlist matches are made by the database when a matching item is received at the store (before posting)
 * or a reserved item comes back on sale. WishlistAlerts (bottom of this file) shows them in the notification bell.
 * Security is Row Level Security: only Super Admin, Manager and Sales Associate can read or change CRM data.
 */

const CLIENT_WRITE_ROLES = ['consignmentTeam', 'salesAssociate', 'manager', 'superAdmin'];
const CRM_ROLES = ['salesAssociate', 'manager', 'superAdmin'];

const VIP_TIERS = ['Regular', 'Silver', 'Gold', 'Platinum'];
const VIP_TONES = { Platinum: 'info', Gold: 'warning', Silver: 'success', Regular: null };
const HEALTH_TONES = { Healthy: 'success', 'Needs attention': 'warning', 'At risk': 'danger' };
const CUSTOMER_TYPES = { buyer: 'Buyer', consignor: 'Consignor', both: 'Buyer & Consignor' };
const SOCIAL_PLATFORMS = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', whatsapp: 'WhatsApp', other: 'Other' };
const NOTE_CATEGORIES = {
  refreshments: 'Drinks & refreshments',
  brands: 'Preferred brands',
  styles: 'Styles & product types',
  habits: 'Habits & preferences',
  personal: 'Personal details',
  other: 'Other observations',
};
const CONTACT_CHANNELS = {
  whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram', phone: 'Phone call',
  sms: 'SMS', email: 'Email', in_person: 'In person', other: 'Other',
};
const WISH_STATUS = {
  waiting: ['Waiting', 'info'], matched: ['Match found', 'warning'], notified: ['Customer notified', 'success'],
  purchased: ['Purchased', 'success'], removed: ['Removed', 'danger'],
};
const PROFILE_TABS = [
  ['overview', 'Overview'], ['wishlist', 'Wishlist'], ['orders', 'Orders'], ['whatsapp', 'WhatsApp'],
  ['relationship', 'Relationship'], ['tasks', 'Tasks'], ['files', 'Files'], ['activity', 'Activity'],
];
const CUSTOMER_FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const CUSTOMER_FILE_MAX = 10 * 1024 * 1024;

const ClientsPage = {
  view: 'customers',

  // Customers list
  custSearch: '',
  custTiers: null,
  custTypes: null,
  custAssigned: null,
  custHealth: null,
  custSort: 'recent',
  custPage: 1,
  custPageSize: 15,

  // Profile
  profileId: null,
  profileTab: 'overview',
  profile: null,        // details loaded for profileId
  profileLoading: false,
  profileError: '',

  // Inquiries list
  searchKeyword: '',
  sortBy: 'recently',
  filterRange: null,
  inqStatus: null,
  inqRole: null,
  inqSource: null,
  inqAssigned: null,
  inqResult: null,
  inqVip: 'all',
  activityPage: 1,
  activityPageSize: 5,
  inquiryPage: 1,
  inquiryPageSize: 10,

  canWrite() {
    const role = Session.currentUser && Session.currentUser.role;
    return CLIENT_WRITE_ROLES.includes(role);
  },
  isCrmUser() {
    const role = Session.currentUser && Session.currentUser.role;
    return CRM_ROLES.includes(role);
  },
  myId() { return Session.currentUser && Session.currentUser.uid; },
  isOwner() { return !!Session.currentUser && Session.currentUser.role === 'superAdmin'; },

  // ------------------------------------------------------------------ small formatters
  peso(n) { return `₱${formatAmount(Number(n) || 0)}`; },
  date(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' });
  },
  dateTime(iso) { return iso ? DataStore.formatDateTime(iso) : '—'; },
  ago(iso) {
    if (!iso) return 'Never';
    const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    if (days < 30) return `${days} days ago`;
    if (days < 365) return `${Math.floor(days / 30)} mo ago`;
    return `${Math.floor(days / 365)} yr ago`;
  },
  staffName(id) {
    if (!id) return '';
    const s = (DB.staffNames && DB.staffNames.get(id)) || '';
    return s || '(unknown)';
  },
  vipBadge(tier) {
    const tone = VIP_TONES[tier];
    return tone ? badge(tier, tone) : `<span class="cell-muted">${escapeHtml(tier || 'Regular')}</span>`;
  },
  /** Birthday text: "Mar 14 · in 23 days" (and age when the year is known). */
  birthdayInfo(dateStr) {
    if (!dateStr) return null;
    const b = DataStore.parseDateOnly(dateStr);
    const today = drToday();
    let next = new Date(today.getFullYear(), b.getMonth(), b.getDate());
    if (next < today) next = new Date(today.getFullYear() + 1, b.getMonth(), b.getDate());
    const days = Math.round((next - today) / 86400000);
    const age = next.getFullYear() - b.getFullYear();
    const label = b.toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
    return { days, age, label, when: days === 0 ? 'Today! 🎂' : days === 1 ? 'Tomorrow' : `in ${days} days` };
  },
  whatsappLink(c) {
    const raw = Validate.normalizePhone(c.whatsapp || c.phone || '');
    if (!/^09\d{9}$/.test(raw)) return '';
    return `https://wa.me/63${raw.slice(1)}`;
  },
  customerById(id) { return (DB.customers || []).find((c) => c.id === id) || null; },

  /** Where a matched item is right now, in plain words. */
  matchItemState(item) {
    if (!item) return ['No longer available', 'danger'];
    const listing = Array.isArray(item.listings) ? item.listings[0] : item.listings;
    const ls = listing && listing.inventory_status;
    if (ls === 'reserved') return ['Reserved by another buyer', 'danger'];
    if (ls === 'sold' || item.current_stage === 'sold') return ['Sold', 'danger'];
    if (['closed_fake', 'closed_rejected', 'archived'].includes(item.current_stage)) return ['No longer available', 'danger'];
    if (item.current_stage === 'publish_item') return ['Available now', 'success'];
    if (['photography', 'photo_editing_approval'].includes(item.current_stage)) return ['Arrived · being photographed', 'warning'];
    if (['manager_approval', 'pricing_markup', 'listing_creation'].includes(item.current_stage)) return ['Arrived · being prepared for posting', 'warning'];
    return ['Arrived · being authenticated', 'warning'];
  },

  // ================================================================== RENDER
  render() {
    if (this.profileId) return this.renderProfile();
    const tab = (key, label, n) => `<button type="button" class="sales-tab${this.view === key ? ' active' : ''}" data-crm-view="${key}" aria-pressed="${this.view === key}">${label}${n === null ? '' : ` (${n.toLocaleString()})`}</button>`;
    const showCustomers = this.isCrmUser();
    if (!showCustomers) this.view = 'inquiries';
    return `
      <h1 class="page-title">Customer Relationship Management</h1>
      ${showCustomers ? `<div style="display:flex; gap:8px; margin-bottom:16px; flex-wrap:wrap; align-items:center;">
        ${tab('customers', 'Customers', (DB.customers || []).length)}
        ${tab('inquiries', 'Client Inquiries', DB.inquiryCount || 0)}
        ${this.view === 'customers' ? '<button class="btn-add" id="crm-add-customer" style="margin-left:auto;">+ Add Customer</button>' : ''}
      </div>` : ''}
      ${this.view === 'customers' ? this.renderCustomers() : this.renderInquiries()}`;
  },

  afterRender() {
    DataStore.refreshIfStale();
    document.querySelectorAll('[data-crm-view]').forEach((b) => b.addEventListener('click', () => {
      this.view = b.dataset.crmView;
      Router.rerender();
    }));
    if (this.profileId) return this.bindProfile();
    if (this.view === 'customers') this.bindCustomers();
    else this.bindInquiries();
  },

  // ================================================================== CUSTOMERS LIST
  filteredCustomers() {
    let list = [...(DB.customers || [])];
    if (this.custSearch) {
      const kw = this.custSearch.toLowerCase();
      const digits = kw.replace(/\D/g, '');
      list = list.filter((c) => [c.name, c.code, c.email, c.socialHandle].some((v) => String(v || '').toLowerCase().includes(kw))
        || (digits.length >= 3 && String(c.phone || '').replace(/\D/g, '').includes(digits)));
    }
    if (this.custTiers) list = list.filter((c) => this.custTiers.includes(c.vipTier));
    if (this.custTypes) list = list.filter((c) => this.custTypes.includes(c.type));
    if (this.custHealth) list = list.filter((c) => this.custHealth.includes(c.healthLabel));
    if (this.custAssigned) list = list.filter((c) => this.custAssigned.includes(c.assignedId || 'none'));
    const by = {
      recent: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
      name: (a, b) => a.name.localeCompare(b.name),
      spend: (a, b) => b.lifetimeSpend - a.lifetimeSpend,
      contact: (a, b) => new Date(b.lastContact || 0) - new Date(a.lastContact || 0),
      match: (a, b) => b.newMatches - a.newMatches || b.lifetimeSpend - a.lifetimeSpend,
    }[this.custSort];
    if (by) list.sort(by);
    return list;
  },

  upcomingBirthdays() {
    return (DB.customers || [])
      .map((c) => ({ c, b: this.birthdayInfo(c.birthday) }))
      .filter((x) => x.b && x.b.days <= 7)
      .sort((a, b) => a.b.days - b.b.days);
  },

  renderCustomers() {
    const all = this.filteredCustomers();
    const pages = Math.max(1, Math.ceil(all.length / this.custPageSize));
    this.custPage = Math.min(Math.max(1, this.custPage), pages);
    const rows = all.slice((this.custPage - 1) * this.custPageSize, this.custPage * this.custPageSize);
    const totalMatches = (DB.customers || []).reduce((n, c) => n + c.newMatches, 0);
    const bdays = this.upcomingBirthdays();
    const associates = [{ value: 'none', label: 'Unassigned' }, ...this.assignableStaff().map((s) => ({ value: s.id, label: s.name }))];
    const filtered = this.custSearch || this.custTiers || this.custTypes || this.custAssigned || this.custHealth;

    return `
      ${bdays.length ? `<div class="card" style="margin-bottom:14px; padding:12px 16px; border-left:4px solid var(--gold); font-size:13px;">
        <strong>🎂 Birthdays this week:</strong>
        ${bdays.map((x) => `<button type="button" class="help-link" data-open-customer="${x.c.id}" style="margin-left:6px;">${escapeHtml(x.c.name)}</button> <span class="cell-muted">(${escapeHtml(x.b.when)})</span>`).join(' · ')}
      </div>` : ''}
      ${totalMatches ? `<div class="card" style="margin-bottom:14px; padding:12px 16px; border-left:4px solid var(--warning-amber); font-size:13px;">
        <strong>${totalMatches} wishlist match${totalMatches === 1 ? '' : 'es'}</strong> waiting for a customer to be told. <button type="button" class="btn-secondary" id="crm-show-matches" style="margin-left:8px; padding:3px 10px; font-size:12px;">Show them</button>
      </div>` : ''}
      <div class="filter-toolbar-row" style="margin-bottom:14px;">
        <div class="filter-controls-group">
          ${renderUniversalSearchBar('crm-customer-search', 'Search name, phone, email, ID…')}
          ${renderTreeFilter('crm-tier', { label: 'VIP Tier', items: VIP_TIERS.map((t) => ({ value: t, label: t })), selected: this.custTiers, search: false })}
          ${renderTreeFilter('crm-type', { label: 'Type', items: Object.entries(CUSTOMER_TYPES).map(([value, label]) => ({ value, label })), selected: this.custTypes, search: false })}
          ${renderTreeFilter('crm-assigned', { label: 'Assigned To', items: associates, selected: this.custAssigned, searchPlaceholder: 'Search staff' })}
          ${renderTreeFilter('crm-sort', {
            label: 'Sort',
            items: [['recent', 'Recently Added'], ['name', 'Name A-Z'], ['spend', 'Highest Spend'], ['contact', 'Last Contact'], ['match', 'Wishlist Matches']].map(([value, label]) => ({ value, label })),
            selected: this.custSort, single: true, defaultValue: 'recent', search: false,
          })}
          ${filtered ? '<button type="button" class="btn-secondary" id="crm-reset" style="padding:6px 14px; font-size:12.5px;">Reset Filters</button>' : ''}
        </div>
      </div>

      <div class="chart-card">
        <div class="table-scroll">
          <table class="data-table crm-table">
            <thead><tr>
              <th>Customer</th><th>Date Added</th><th>Phone</th><th>VIP Tier</th>
              <th style="text-align:right;">Lifetime Spend</th><th style="text-align:center;">Orders</th>
              <th>Last Contact</th><th>Assigned To</th><th style="text-align:center;">Match</th>
            </tr></thead>
            <tbody>
              ${rows.length ? rows.map((c) => `
                <tr class="crm-row" data-open-customer="${c.id}" tabindex="0" title="Open ${escapeHtml(c.name)}'s profile">
                  <td><div class="cell-bold crm-name">${escapeHtml(c.name)}</div><div class="cell-muted" style="font-size:11.5px;">${escapeHtml(c.code)} · ${escapeHtml(CUSTOMER_TYPES[c.type] || c.type)}</div></td>
                  <td style="white-space:nowrap;">${escapeHtml(this.date(c.createdAt))}</td>
                  <td style="white-space:nowrap;">${escapeHtml(c.phone || '—')}</td>
                  <td>${this.vipBadge(c.vipTier)}</td>
                  <td style="text-align:right; white-space:nowrap;">${c.lifetimeSpend ? this.peso(c.lifetimeSpend) : '<span class="cell-muted">₱0</span>'}</td>
                  <td style="text-align:center;">${c.orders}</td>
                  <td style="white-space:nowrap;" title="${escapeHtml(this.dateTime(c.lastContact))}">${escapeHtml(this.ago(c.lastContact))}</td>
                  <td style="white-space:nowrap;" class="${c.assignedId ? '' : 'cell-muted'}">${c.assignedId ? escapeHtml(this.staffName(c.assignedId)) : 'Unassigned'}</td>
                  <td style="text-align:center;">${c.newMatches ? badge(`${c.newMatches} new`, 'warning') : (c.openWishlist ? `<span class="cell-muted" title="Open wishlist items">${c.openWishlist} wish</span>` : '<span class="cell-muted">—</span>')}</td>
                </tr>`).join('') : `<tr><td colspan="9" class="cell-muted" style="padding:20px; text-align:center;">${(DB.customers || []).length ? 'No customers match your search or filters.' : 'No customers yet.'}</td></tr>`}
              ${fillerRows(rows.length, this.custPageSize, 9, pages)}
            </tbody>
          </table>
        </div>
        ${pages > 1 ? `<div class="pagination" id="crm-pagination">${renderPaginationButtons(this.custPage, pages)}</div>` : ''}
        <p class="cell-muted" style="font-size:12px; margin-top:6px;">${all.length.toLocaleString()} customer${all.length === 1 ? '' : 's'} · click a customer to open their profile.</p>
      </div>`;
  },

  bindCustomers() {
    const search = document.getElementById('crm-customer-search');
    if (search) {
      search.value = this.custSearch;
      search.addEventListener('input', debounce((e) => {
        this.custSearch = e.target.value.trim();
        this.custPage = 1;
        Router.rerender();
        const s = document.getElementById('crm-customer-search');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }, 300));
    }
    const apply = (key) => (v) => { this[key] = v; this.custPage = 1; Router.rerender(); };
    bindTreeFilter('crm-tier', apply('custTiers'));
    bindTreeFilter('crm-type', apply('custTypes'));
    bindTreeFilter('crm-health', apply('custHealth'));
    bindTreeFilter('crm-assigned', apply('custAssigned'));
    bindTreeFilter('crm-sort', apply('custSort'));
    document.getElementById('crm-reset')?.addEventListener('click', () => {
      Object.assign(this, { custSearch: '', custTiers: null, custTypes: null, custAssigned: null, custHealth: null, custPage: 1 });
      Router.rerender();
    });
    document.getElementById('crm-show-matches')?.addEventListener('click', () => {
      Object.assign(this, { custSearch: '', custTiers: null, custTypes: null, custAssigned: null, custHealth: null, custSort: 'match', custPage: 1 });
      Router.rerender();
    });
    document.getElementById('crm-pagination')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-page]');
      if (!b || b.disabled) return;
      this.custPage = parseInt(b.dataset.page, 10);
      Router.rerender();
    });
    document.getElementById('crm-add-customer')?.addEventListener('click', () => this.openCustomerForm(null));
    this.bindOpenCustomer(document);
  },

  bindOpenCustomer(root) {
    root.querySelectorAll('[data-open-customer]').forEach((el) => {
      const open = () => this.openProfile(el.dataset.openCustomer);
      el.addEventListener('click', open);
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    });
  },

  /** Sales associates plus managers and the owner, for "Assigned To" and task assignees. */
  assignableStaff() {
    const list = [];
    const seen = new Set();
    for (const a of DB.salesAssociates || []) { list.push({ id: a.id, name: a.associateName }); seen.add(a.id); }
    for (const s of DB.staffDirectory || []) {
      if (!seen.has(s.id) && s.is_active && ['manager', 'super_admin', 'sales_associate'].includes(s.role)) {
        list.push({ id: s.id, name: s.full_name || '(unnamed)' });
        seen.add(s.id);
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  },

  // ================================================================== PROFILE
  async openProfile(id, tab = 'overview') {
    this.profileId = id;
    this.profileTab = tab;
    this.profile = null;
    this.profileError = '';
    if (Router.currentRoute !== 'clients') Router.navigate('clients');
    else Router.rerender();
    await this.loadProfile();
  },

  closeProfile() {
    this.profileId = null;
    this.profile = null;
    Router.rerender();
  },

  async loadProfile() {
    const id = this.profileId;
    if (!id) return;
    this.profileLoading = true;
    try {
      const c = await sbClient.from('customer_summary').select('*').eq('id', id).maybeSingle();
      if (c.error) throw c.error;
      if (!c.data) throw new Error('This customer could not be found.');
      const cust = DataStore.mapCustomer(c.data);
      const itemCols = 'id, item_code, brand, model, color, price, asking_price, current_stage, listings(inventory_status)';
      const [wish, matches, notes, tasks, contacts, files, sales, inquiries, items] = await Promise.all([
        sbClient.from('customer_wishlist').select('*').eq('customer_id', id).order('created_at', { ascending: false }),
        sbClient.from('wishlist_matches').select(`id, wishlist_id, status, matched_at, handled_by, handled_at, consignment_items(${itemCols})`).eq('customer_id', id).order('matched_at', { ascending: false }),
        sbClient.from('customer_notes').select('*').eq('customer_id', id).order('created_at', { ascending: false }),
        sbClient.from('customer_tasks').select('*').eq('customer_id', id).order('created_at', { ascending: false }),
        sbClient.from('customer_contacts').select('*').eq('customer_id', id).order('contacted_at', { ascending: false }).limit(200),
        sbClient.from('customer_files').select('*').eq('customer_id', id).order('uploaded_at', { ascending: false }),
        sbClient.from('sales_transactions').select('id, sale_price, total_due, sale_type, payment_status, payout_status, sold_at, sale_channel, consignment_items(item_code, brand, model)').eq('customer_id', id).order('sold_at', { ascending: false }),
        sbClient.from('inquiries').select('id, client_role, inquiry_channel, inquiry_status, transaction_result, assigned_associate_id, created_at').eq('customer_id', id).order('created_at', { ascending: false }).limit(200),
        cust.consignorId
          ? sbClient.from('consignment_items').select('id, item_code, brand, model, current_stage, price, consignor_payout, created_at').eq('consignor_id', cust.consignorId).order('created_at', { ascending: false })
          : Promise.resolve({ data: [], error: null }),
      ]);
      const firstError = [wish, matches, notes, tasks, contacts, files, sales, inquiries, items].find((r) => r.error);
      if (firstError) throw firstError.error;
      if (this.profileId !== id) return; // user moved on
      this.profile = {
        customer: cust,
        wishlist: wish.data,
        matches: matches.data,
        notes: notes.data,
        tasks: tasks.data,
        contacts: contacts.data,
        files: files.data,
        sales: sales.data,
        inquiries: inquiries.data,
        items: items.data,
      };
      // keep the list row in step with the fresh numbers
      const idx = (DB.customers || []).findIndex((x) => x.id === id);
      if (idx >= 0) DB.customers[idx] = cust;
    } catch (err) {
      console.error('Loading customer failed:', err);
      this.profileError = err.message || 'The customer profile could not be loaded.';
    } finally {
      this.profileLoading = false;
    }
    if (this.profileId === id && Router.currentRoute === 'clients') Router.rerender();
  },

  async reloadProfile(toast) {
    if (toast) showToast(toast);
    await this.loadProfile();
  },
    renderProfile() {
    const back = '<button type="button" class="btn-secondary" id="crm-back" style="padding:6px 14px; font-size:12.5px; margin-bottom:14px;"><i class="fa-solid fa-arrow-left"></i> Back</button>';
    if (this.profileError) return `${back}<div class="card"><p>${escapeHtml(this.profileError)}</p></div>`;
    if (!this.profile) {
      const c = this.customerById(this.profileId);
      return `${back}<div class="card"><p class="cell-muted">Loading ${c ? escapeHtml(c.name) + "'s" : 'the'} profile…</p></div>`;
    }
    const p = this.profile;
    const c = p.customer;
    const openWish = p.wishlist.filter((w) => ['waiting', 'matched', 'notified'].includes(w.status)).length;
    const newMatches = p.matches.filter((m) => m.status === 'new').length;
    const openTasks = p.tasks.filter((t) => t.status === 'open').length;
    const count = { wishlist: newMatches || openWish, orders: p.sales.length + p.items.length, whatsapp: p.contacts.length, relationship: p.notes.length, tasks: openTasks, files: p.files.length };
    const bday = this.birthdayInfo(c.birthday);
    const card = (title, value, sub = '') => `<div class="stat-card"><div class="stat-title">${title}</div><div class="stat-value-row"><span class="stat-value" style="font-size:24px;">${value}</span></div>${sub ? `<div style="font-size:11.5px; opacity:.8; margin-top:4px;">${sub}</div>` : ''}</div>`;

    return `
      ${back}
      <div class="card crm-profile-head" style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap;">
          <div>
            <h1 class="page-title" style="margin:0 0 4px;">${escapeHtml(c.name)}</h1>
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; font-size:12.5px;">
              <span class="cell-muted">${escapeHtml(c.code)}</span>
              ${this.vipBadge(c.vipTier)}
              ${badge(CUSTOMER_TYPES[c.type] || c.type, 'info')}
              ${bday && bday.days <= 7 ? badge(`Birthday ${bday.when}`, 'warning') : ''}
              <span class="cell-muted">Assigned to <strong>${c.assignedId ? escapeHtml(this.staffName(c.assignedId)) : 'nobody yet'}</strong></span>
            </div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${c.chatLink ? `<a class="btn-secondary" style="padding:7px 14px; font-size:12.5px; text-decoration:none;" href="${escapeHtml(c.chatLink)}" target="_blank" rel="noopener noreferrer"><i class="fa-brands fa-facebook-messenger"></i> Open Chat</a>` : ''}
            ${this.whatsappLink(c) ? `<a class="btn-secondary" style="padding:7px 14px; font-size:12.5px; text-decoration:none;" href="${this.whatsappLink(c)}" target="_blank" rel="noopener noreferrer"><i class="fa-brands fa-whatsapp"></i> WhatsApp</a>` : ''}
            <button type="button" class="btn-confirm" id="crm-edit-customer" style="padding:7px 14px; font-size:12.5px;"><i class="fa-solid fa-pen"></i> Edit Profile</button>
          </div>
        </div>
      </div>

            <div class="stat-grid" style="margin-bottom:14px;">
        ${card('Lifetime Spend', this.peso(c.lifetimeSpend), `${c.vipTier} tier`)}
        ${card('Total Orders', c.orders, c.consignments ? `${c.consignments} consignment${c.consignments === 1 ? '' : 's'}` : '')}
        ${card('Open Wishlist', openWish, newMatches ? `${newMatches} new match${newMatches === 1 ? '' : 'es'}` : '')}
        ${card('Last Contact', escapeHtml(this.ago(c.lastContact)), escapeHtml(c.lastContact ? this.date(c.lastContact) : ''))}

      </div>

      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:14px;" role="tablist">
        ${PROFILE_TABS.map(([key, label]) => `<button type="button" class="sales-tab${this.profileTab === key ? ' active' : ''}" data-profile-tab="${key}" role="tab" aria-selected="${this.profileTab === key}">${label}${count[key] ? ` (${count[key]})` : ''}</button>`).join('')}
      </div>
      <div class="card">${this.renderProfileTab()}</div>`;
  },

  renderProfileTab() {
    switch (this.profileTab) {
      case 'wishlist': return this.tabWishlist();
      case 'orders': return this.tabOrders();
      case 'whatsapp': return this.tabWhatsapp();
      case 'relationship': return this.tabRelationship();
      case 'tasks': return this.tabTasks();
      case 'files': return this.tabFiles();
      case 'activity': return this.tabActivity();
      default: return this.tabOverview();
    }
  },

  detailGrid(pairs) {
    return `<div class="crm-detail-grid">${pairs.map(([k, v]) => `<div><div class="cell-muted" style="font-size:11.5px;">${escapeHtml(k)}</div><div style="font-weight:600; font-size:13px; overflow-wrap:anywhere;">${v || '<span class="cell-muted" style="font-weight:400;">—</span>'}</div></div>`).join('')}</div>`;
  },

  tabOverview() {
    const p = this.profile;
    const c = p.customer;
    const bday = this.birthdayInfo(c.birthday);
    const social = c.socialHandle ? `${escapeHtml(c.socialHandle)}${c.socialPlatform ? ` <span class="cell-muted">(${escapeHtml(SOCIAL_PLATFORMS[c.socialPlatform] || c.socialPlatform)})</span>` : ''}` : '';
    const openTasks = p.tasks.filter((t) => t.status === 'open').slice(0, 4);
    const notes = p.notes.slice(0, 4);
    return `
      <div class="card-title" style="margin-bottom:12px;">Customer Details</div>
      ${this.detailGrid([
        ['Full name', escapeHtml(c.name)],
        ['Customer ID', escapeHtml(c.code)],
        ['Phone', escapeHtml(c.phone)],
        ['Email', c.email ? `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>` : ''],
        ['Birthday', bday ? `${escapeHtml(bday.label)} <span class="cell-muted" style="font-weight:400;">· turns ${bday.age} ${escapeHtml(bday.when)}</span>` : ''],
        ['Address', escapeHtml(c.address)],
        ['IG / FB username', social],
        ['Chat link (Business Suite)', c.chatLink ? `<a href="${escapeHtml(c.chatLink)}" target="_blank" rel="noopener noreferrer">Open conversation</a>` : ''],
        ['WhatsApp', escapeHtml(c.whatsapp || '')],
        ['Customer type', escapeHtml(CUSTOMER_TYPES[c.type] || c.type)],
        ['VIP tier', `${this.vipBadge(c.vipTier)} <span class="cell-muted" style="font-weight:400; font-size:11.5px;">${c.vipOverride ? '(set manually)' : '(from lifetime spend)'}</span>`],
        ['Assigned to', c.assignedId ? escapeHtml(this.staffName(c.assignedId)) : ''],
        ['First source', escapeHtml(INQUIRY_CHANNELS[c.source] || c.source || '')],
        ['Date added', escapeHtml(this.date(c.createdAt))],
      ])}
      <div class="section-grid" style="margin-top:18px; align-items:flex-start;">
        <div class="col-wide">
          <div class="toolbar-row" style="margin-bottom:8px;"><span class="card-title">Relationship Notes</span><button type="button" class="help-link" data-profile-tab="relationship">View all</button></div>
          ${notes.length ? notes.map((n) => this.noteHtml(n, false)).join('') : '<p class="cell-muted" style="font-size:12.5px;">No notes yet. Add likes, preferences and observations under Relationship.</p>'}
        </div>
        <div class="col-narrow">
          <div class="toolbar-row" style="margin-bottom:8px;"><span class="card-title">Open Tasks</span><button type="button" class="help-link" data-profile-tab="tasks">View all</button></div>
          ${openTasks.length ? openTasks.map((t) => `<div class="feed-item"><div class="feed-desc">${escapeHtml(t.title)}</div><div class="feed-time">${t.due_date ? `Due ${escapeHtml(this.date(t.due_date))}` : 'No due date'}${t.assigned_to ? ` · ${escapeHtml(this.staffName(t.assigned_to))}` : ''}</div></div>`).join('') : '<p class="cell-muted" style="font-size:12.5px;">No open tasks.</p>'}
        </div>
      </div>`;
  },

  // ------------------------------------------------------------------ Wishlist tab
  tabWishlist() {
    const p = this.profile;
    const byWish = new Map();
    for (const m of p.matches) {
      if (!byWish.has(m.wishlist_id)) byWish.set(m.wishlist_id, []);
      byWish.get(m.wishlist_id).push(m);
    }
    const open = p.wishlist.filter((w) => ['waiting', 'matched', 'notified'].includes(w.status));
    const closed = p.wishlist.filter((w) => !['waiting', 'matched', 'notified'].includes(w.status));
    const wishCard = (w) => {
      const [label, tone] = WISH_STATUS[w.status] || [w.status, 'info'];
      const desc = [w.model, w.color, w.category].filter(Boolean).join(' · ');
      const matches = (byWish.get(w.id) || []).filter((m) => m.status !== 'expired' || w.status === 'purchased');
      const isOpen = ['waiting', 'matched', 'notified'].includes(w.status);
      return `
        <div class="crm-wish">
          <div style="display:flex; justify-content:space-between; gap:10px; flex-wrap:wrap;">
            <div>
              <div style="font-weight:700; font-size:14px;">${escapeHtml(w.brand)}${desc ? ` <span style="font-weight:500;">${escapeHtml(desc)}</span>` : ''}</div>
              <div class="cell-muted" style="font-size:12px;">${w.max_budget ? `Budget up to ${this.peso(w.max_budget)} · ` : ''}Added ${escapeHtml(this.date(w.created_at))}${w.inquiry_id ? ' · from an inquiry' : ''}</div>
              ${w.notes ? `<div style="font-size:12.5px; margin-top:4px;">${escapeHtml(w.notes)}</div>` : ''}
            </div>
            <div style="display:flex; gap:6px; align-items:flex-start; flex-wrap:wrap;">
              ${badge(label, tone)}
              ${isOpen ? `<button type="button" class="icon-btn" data-edit-wish="${w.id}" title="Edit"><i class="fa-solid fa-pen"></i></button>
              <button type="button" class="btn-secondary" style="padding:3px 10px; font-size:12px;" data-wish-status="purchased" data-wish-id="${w.id}">Purchased</button>
              <button type="button" class="btn-secondary" style="padding:3px 10px; font-size:12px;" data-wish-status="removed" data-wish-id="${w.id}">Remove</button>`
              : `<button type="button" class="btn-secondary" style="padding:3px 10px; font-size:12px;" data-wish-status="waiting" data-wish-id="${w.id}">Reopen</button>`}
            </div>
          </div>
          ${matches.length ? `<div class="crm-match-list">${matches.map((m) => this.matchHtml(m)).join('')}</div>` : (isOpen ? '<div class="cell-muted" style="font-size:12px; margin-top:6px;">No matching item yet. You\'ll get a bell alert as soon as one arrives at the store.</div>' : '')}
        </div>`;
    };
    return `
      <div class="toolbar-row" style="margin-bottom:10px;">
        <span class="card-title">Wishlist</span>
        <button type="button" class="btn-add" id="crm-add-wish">+ Add to Wishlist</button>
      </div>
      <p class="cell-muted" style="font-size:12.5px; margin-bottom:12px;">When a matching item is received at the store (before it is photographed and posted), or a reserved item is back on sale, the assigned associate, managers and the owner get a bell alert.</p>
      ${open.length ? open.map(wishCard).join('') : '<p class="cell-muted">No open wishlist items.</p>'}
      ${closed.length ? `<div class="card-title" style="margin:18px 0 8px; font-size:13px;">Closed</div>${closed.map(wishCard).join('')}` : ''}`;
  },

  matchHtml(m) {
    const it = m.consignment_items;
    const [state, tone] = this.matchItemState(it);
    const price = it ? (it.price || it.asking_price) : null;
    const status = { new: badge('New match', 'warning'), notified: badge('Customer told', 'success'), dismissed: badge('Dismissed', 'info'), expired: badge('Expired', 'danger') }[m.status] || '';
    return `
      <div class="crm-match">
        <div>
          <strong>${escapeHtml(it ? it.item_code : 'Item')}</strong> · ${escapeHtml(it ? [it.brand, it.model, it.color].filter(Boolean).join(' ') : 'No longer in the system')}
          ${price ? ` · ${this.peso(price)}${it.price ? '' : ' <span class="cell-muted">(asking)</span>'}` : ''}
          <div style="font-size:11.5px; margin-top:2px;">${badge(state, tone)} <span class="cell-muted">Matched ${escapeHtml(this.dateTime(m.matched_at))}${m.handled_by ? ` · ${escapeHtml(m.status === 'notified' ? 'told' : 'handled')} by ${escapeHtml(this.staffName(m.handled_by))}` : ''}</span></div>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          ${status}
          ${m.status === 'new' ? `<button type="button" class="btn-confirm" style="padding:4px 10px; font-size:12px;" data-match-status="notified" data-match-id="${m.id}">Mark Customer Told</button>
          <button type="button" class="btn-secondary" style="padding:4px 10px; font-size:12px;" data-match-status="dismissed" data-match-id="${m.id}">Dismiss</button>` : ''}
        </div>
      </div>`;
  },

  openWishForm(existing, inquiryId = null) {
    const brands = [...new Set((DB.pipelineItems || []).map((i) => i.brand).filter(Boolean))].sort();
    const w = existing || {};
    const html = `
      <form id="wish-form">
        <datalist id="wish-brands">${brands.map((b) => `<option value="${escapeHtml(b)}">`).join('')}</datalist>
        <div class="field-group"><label class="field-label">Brand *</label><input class="field-input" name="brand" list="wish-brands" required value="${escapeHtml(w.brand || '')}" placeholder="e.g. Hermes"></div>
        <div class="field-group"><label class="field-label">Model / item name</label><input class="field-input" name="model" value="${escapeHtml(w.model || '')}" placeholder="e.g. Birkin 25 (leave blank for any)"></div>
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Color</label><input class="field-input" name="color" value="${escapeHtml(w.color || '')}" placeholder="Any"></div>
          <div class="field-group" style="flex:1;"><label class="field-label">Category</label>
            <select class="field-input" name="category"><option value="">Any</option>${ITEM_CATEGORIES.map((cat) => `<option ${w.category === cat ? 'selected' : ''}>${cat}</option>`).join('')}</select></div>
        </div>
        <div class="field-group"><label class="field-label">Budget up to (₱)</label><input class="field-input" name="budget" inputmode="numeric" value="${w.max_budget ? formatAmount(w.max_budget) : ''}" placeholder="Leave blank for any price"></div>
        <div class="field-group"><label class="field-label">Notes</label><textarea class="field-input" name="notes" rows="2" placeholder="e.g. Prefers gold hardware, needs it before Christmas">${escapeHtml(w.notes || '')}</textarea></div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-confirm">${existing ? 'Save Changes' : 'Add to Wishlist'}</button></div>
      </form>`;
    const overlay = openModal({ title: existing ? 'Edit Wishlist Item' : 'Add to Wishlist', bodyHtml: html });
    const form = overlay.querySelector('#wish-form');
    bindAmountInput(form.querySelector('[name="budget"]'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = (n) => form.querySelector(`[name="${n}"]`);
      const t = (n) => f(n).value.trim();
      const budget = amountDigits(t('budget'));
      if (Validate.show(form, [
        [f('brand'), Validate.itemText(t('brand'), 'Brand', true, 60)],
        [f('model'), Validate.itemText(t('model'), 'Model', false, 120)],
        [f('color'), Validate.itemText(t('color'), 'Color', false, 60)],
        [f('budget'), Validate.amount(budget, 'Budget', false)],
        [f('notes'), Validate.notes(t('notes'), 'Notes', false, 500)],
      ])) return;
      const row = {
        brand: t('brand'), model: t('model') || null, color: t('color') || null, category: t('category') || null,
        max_budget: budget ? Number(budget) : null, notes: t('notes') || null,
      };
      const btn = form.querySelector('[type="submit"]');
      btn.disabled = true;
      const { error } = existing
        ? await sbClient.from('customer_wishlist').update(row).eq('id', existing.id)
        : await sbClient.from('customer_wishlist').insert({ ...row, customer_id: this.profileId, inquiry_id: inquiryId });
      if (error) { btn.disabled = false; showToast(`Could not save the wishlist item: ${error.message}`); return; }
      closeModal();
      await this.reloadProfile(existing ? 'Wishlist item updated.' : 'Added to the wishlist. Matching items in stock or arriving are checked right away.');
      WishlistAlerts.refresh();
    });
  },

  // ------------------------------------------------------------------ Orders tab
  tabOrders() {
    const p = this.profile;
    const saleStatus = (s) => (s.payout_status === 'released' ? badge('Completed', 'success')
      : s.payment_status === 'verified' ? badge('Paid', 'success') : badge('Payment pending', 'warning'));
    return `
      <div class="card-title" style="margin-bottom:10px;">Purchases (${p.sales.length})</div>
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>Date</th><th>Item</th><th>Type</th><th style="text-align:right;">Price</th><th>Status</th></tr></thead>
        <tbody>${p.sales.length ? p.sales.map((s) => `<tr>
          <td style="white-space:nowrap;">${escapeHtml(this.date(s.sold_at))}</td>
          <td><strong>${escapeHtml(s.consignment_items ? s.consignment_items.item_code : '')}</strong> ${escapeHtml(s.consignment_items ? [s.consignment_items.brand, s.consignment_items.model].filter(Boolean).join(' ') : '')}</td>
          <td>${escapeHtml(s.sale_type === 'layaway' ? 'Layaway' : 'Full payment')}</td>
          <td style="text-align:right; white-space:nowrap;">${this.peso(s.sale_price)}</td>
          <td>${saleStatus(s)}</td></tr>`).join('') : '<tr><td colspan="5" class="cell-muted" style="text-align:center; padding:14px;">No purchases recorded yet.</td></tr>'}</tbody>
      </table></div>
      <p class="cell-muted" style="font-size:12px; margin:6px 0 18px;">Lifetime spend counts verified purchases only. Sales are linked to this customer by the buyer's phone number.</p>
      <div class="card-title" style="margin-bottom:10px;">Consignments (${p.items.length})</div>
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>Item ID</th><th>Item</th><th>Stage</th><th style="text-align:right;">Price</th><th>Added</th></tr></thead>
        <tbody>${p.items.length ? p.items.map((i) => `<tr>
          <td><strong>${escapeHtml(i.item_code)}</strong></td>
          <td>${escapeHtml([i.brand, i.model].filter(Boolean).join(' '))}</td>
          <td>${escapeHtml((typeof STAGE_LABELS !== 'undefined' && STAGE_LABELS[i.current_stage]) || i.current_stage)}</td>
          <td style="text-align:right; white-space:nowrap;">${i.price ? this.peso(i.price) : '—'}</td>
          <td style="white-space:nowrap;">${escapeHtml(this.date(i.created_at))}</td></tr>`).join('') : `<tr><td colspan="5" class="cell-muted" style="text-align:center; padding:14px;">${this.profile.customer.consignorId ? 'No consignments yet.' : 'Not linked to a consignor record.'}</td></tr>`}</tbody>
      </table></div>`;
  },

  // ------------------------------------------------------------------ WhatsApp tab (contact log)
  tabWhatsapp() {
    const p = this.profile;
    const c = p.customer;
    const wa = this.whatsappLink(c);
    return `
      <div class="toolbar-row" style="margin-bottom:10px; flex-wrap:wrap; gap:8px;">
        <span class="card-title">Conversations</span>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          ${wa ? `<a class="btn-secondary" style="padding:6px 12px; font-size:12.5px; text-decoration:none;" href="${wa}" target="_blank" rel="noopener noreferrer"><i class="fa-brands fa-whatsapp"></i> Open WhatsApp Chat</a>` : ''}
          ${c.chatLink ? `<a class="btn-secondary" style="padding:6px 12px; font-size:12.5px; text-decoration:none;" href="${escapeHtml(c.chatLink)}" target="_blank" rel="noopener noreferrer"><i class="fa-brands fa-facebook-messenger"></i> Open Business Suite Chat</a>` : ''}
          <button type="button" class="btn-add" id="crm-log-contact">+ Log Conversation</button>
        </div>
      </div>
      <p class="cell-muted" style="font-size:12.5px; margin-bottom:12px;">${wa ? '' : 'Add a phone or WhatsApp number in Edit Profile to open WhatsApp from here. '}${c.chatLink ? '' : 'Paste the customer\'s Meta Business Suite / Messenger / IG conversation link in Edit Profile to open it from here. '}Log each chat, call or visit so the team knows the last contact.</p>
      ${p.contacts.length ? p.contacts.map((x) => `
        <div class="feed-item" style="display:flex; justify-content:space-between; gap:10px;">
          <div>
            <div class="feed-desc"><strong>${escapeHtml(CONTACT_CHANNELS[x.channel] || x.channel)}</strong> <span class="cell-muted">· ${x.direction === 'incoming' ? 'Customer reached out' : 'We reached out'}</span></div>
            <div style="font-size:13px; margin:3px 0; white-space:pre-wrap;">${escapeHtml(x.summary)}</div>
            <div class="feed-time">${escapeHtml(this.dateTime(x.contacted_at))} · ${escapeHtml(this.staffName(x.created_by))}</div>
          </div>
          ${x.created_by === this.myId() || this.isOwner() ? `<button type="button" class="icon-btn danger" data-delete-contact="${x.id}" title="Delete"><i class="fa-solid fa-trash"></i></button>` : ''}
        </div>`).join('') : '<p class="cell-muted">No conversations logged yet.</p>'}`;
  },

  openContactForm() {
    const html = `
      <form id="contact-form">
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Channel</label>
            <select class="field-input" name="channel">${Object.entries(CONTACT_CHANNELS).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div class="field-group" style="flex:1;"><label class="field-label">Who started it</label>
            <select class="field-input" name="direction"><option value="outgoing">We reached out</option><option value="incoming">Customer reached out</option></select></div>
        </div>
        <div class="field-group"><label class="field-label">Date and time</label><input class="field-input" type="datetime-local" name="when" value="${Validate.toLocalInput(new Date())}"></div>
        <div class="field-group"><label class="field-label">Summary *</label><textarea class="field-input" name="summary" rows="4" required placeholder="e.g. Told her the Kelly 25 arrived; she'll visit on Saturday."></textarea></div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-confirm">Save</button></div>
      </form>`;
    const overlay = openModal({ title: 'Log Conversation', bodyHtml: html });
    const form = overlay.querySelector('#contact-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = (n) => form.querySelector(`[name="${n}"]`);
      const when = f('when').value ? new Date(f('when').value) : new Date();
      if (Validate.show(form, [
        [f('summary'), Validate.notes(f('summary').value, 'Summary', true, 1000)],
        [f('when'), when > new Date(Date.now() + 60000) ? 'The date and time cannot be in the future.' : null],
      ])) return;
      form.querySelector('[type="submit"]').disabled = true;
      const { error } = await sbClient.from('customer_contacts').insert({
        customer_id: this.profileId, channel: f('channel').value, direction: f('direction').value,
        summary: f('summary').value.trim(), contacted_at: when.toISOString(), created_by: this.myId(),
      });
      if (error) { form.querySelector('[type="submit"]').disabled = false; showToast(`Could not save: ${error.message}`); return; }
      closeModal();
      this.reloadProfile('Conversation logged.');
    });
  },

  // ------------------------------------------------------------------ Relationship tab (likes, preferences, observations)
  noteHtml(n, withActions = true) {
    const mine = n.created_by === this.myId() || this.isOwner();
    return `
      <div class="feed-item" style="display:flex; justify-content:space-between; gap:10px;">
        <div>
          <div class="feed-desc"><span class="crm-note-cat">${escapeHtml(NOTE_CATEGORIES[n.category] || n.category)}</span></div>
          <div style="font-size:13px; margin:3px 0; white-space:pre-wrap;">${escapeHtml(n.note)}</div>
          <div class="feed-time">${escapeHtml(this.staffName(n.created_by))} · ${escapeHtml(this.date(n.created_at))}${n.updated_at && n.updated_at !== n.created_at && new Date(n.updated_at) - new Date(n.created_at) > 60000 ? ' (edited)' : ''}</div>
        </div>
        ${withActions && mine ? `<div class="row-actions">
          <button type="button" class="icon-btn" data-edit-note="${n.id}" title="Edit"><i class="fa-solid fa-pen"></i></button>
          <button type="button" class="icon-btn danger" data-delete-note="${n.id}" title="Delete"><i class="fa-solid fa-trash"></i></button>
        </div>` : ''}
      </div>`;
  },

  tabRelationship() {
    const p = this.profile;
    const c = p.customer;
    const bday = this.birthdayInfo(c.birthday);
    const groups = Object.keys(NOTE_CATEGORIES).map((k) => [k, p.notes.filter((n) => n.category === k)]).filter(([, list]) => list.length);
    return `
      <div class="crm-bday ${bday && bday.days <= 7 ? 'soon' : ''}">
        <span style="font-size:20px;">🎂</span>
        ${bday ? `<div><strong>${escapeHtml(bday.label)}</strong> · turns ${bday.age} ${escapeHtml(bday.when)}</div>` : '<div class="cell-muted">No birthday on file. Add it in Edit Profile.</div>'}
        <button type="button" class="help-link" id="crm-edit-birthday" style="margin-left:auto;">${bday ? 'Change' : 'Add birthday'}</button>
      </div>
      <div class="toolbar-row" style="margin:16px 0 10px;">
        <span class="card-title">Likes, Preferences &amp; Observations</span>
        <button type="button" class="btn-add" id="crm-add-note">+ Add Note</button>
      </div>
      <p class="cell-muted" style="font-size:12.5px; margin-bottom:10px;">Record what helps the team give a personal touch, e.g. "Likes Coke, no ice", "Prefers gold hardware", "Visits on weekends". Only the author or the owner can edit or delete a note.</p>
      ${groups.length ? groups.map(([k, list]) => `<div style="margin-bottom:12px;">${list.map((n) => this.noteHtml(n)).join('')}</div>`).join('') : '<p class="cell-muted">No notes yet.</p>'}`;
  },

  openNoteForm(existing) {
    const n = existing || {};
    const html = `
      <form id="note-form">
        <div class="field-group"><label class="field-label">Category</label>
          <select class="field-input" name="category">${Object.entries(NOTE_CATEGORIES).map(([v, l]) => `<option value="${v}" ${n.category === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field-group"><label class="field-label">Note *</label><textarea class="field-input" name="note" rows="4" required placeholder="e.g. Likes Coke Zero with ice. Prepare it before meetings.">${escapeHtml(n.note || '')}</textarea></div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-confirm">${existing ? 'Save Changes' : 'Add Note'}</button></div>
      </form>`;
    const overlay = openModal({ title: existing ? 'Edit Note' : 'Add Note', bodyHtml: html });
    const form = overlay.querySelector('#note-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const noteEl = form.querySelector('[name="note"]');
      if (Validate.show(form, [[noteEl, Validate.notes(noteEl.value, 'Note', true, 1000)]])) return;
      form.querySelector('[type="submit"]').disabled = true;
      const row = { category: form.querySelector('[name="category"]').value, note: noteEl.value.trim() };
      const { data, error } = existing
        ? await sbClient.from('customer_notes').update(row).eq('id', existing.id).select('id')
        : await sbClient.from('customer_notes').insert({ ...row, customer_id: this.profileId, created_by: this.myId() }).select('id');
      if (error || !data || !data.length) {
        form.querySelector('[type="submit"]').disabled = false;
        showToast(error ? `Could not save the note: ${error.message}` : 'Only the author or the owner can change this note.');
        return;
      }
      closeModal();
      this.reloadProfile(existing ? 'Note updated.' : 'Note added.');
    });
  },
    // ------------------------------------------------------------------ Tasks tab
  tabTasks() {
    const p = this.profile;
    const today = drToday();
    const open = p.tasks.filter((t) => t.status === 'open').sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999'));
    const done = p.tasks.filter((t) => t.status === 'done');
    const row = (t) => {
      const overdue = t.status === 'open' && t.due_date && DataStore.parseDateOnly(t.due_date) < today;
      const canDelete = t.created_by === this.myId() || this.isOwner();
      return `
        <div class="feed-item crm-task ${t.status === 'done' ? 'done' : ''}" style="display:flex; gap:10px; align-items:flex-start;">
          <input type="checkbox" data-toggle-task="${t.id}" ${t.status === 'done' ? 'checked' : ''} title="Mark as ${t.status === 'done' ? 'open' : 'done'}" style="margin-top:3px; width:16px; height:16px;">
          <div style="flex:1;">
            <div class="feed-desc" style="${t.status === 'done' ? 'text-decoration:line-through; opacity:.6;' : ''}">${escapeHtml(t.title)}</div>
            <div class="feed-time">${t.due_date ? `<span style="${overdue ? 'color:var(--danger-red); font-weight:600;' : ''}">${overdue ? 'Overdue · ' : ''}Due ${escapeHtml(this.date(t.due_date))}</span>` : 'No due date'}${t.assigned_to ? ` · ${escapeHtml(this.staffName(t.assigned_to))}` : ''}${t.done_at ? ` · done ${escapeHtml(this.date(t.done_at))}` : ''}</div>
          </div>
          ${canDelete ? `<button type="button" class="icon-btn danger" data-delete-task="${t.id}" title="Delete"><i class="fa-solid fa-trash"></i></button>` : ''}
        </div>`;
    };
    return `
      <div class="toolbar-row" style="margin-bottom:10px;"><span class="card-title">Follow-up Tasks</span><button type="button" class="btn-add" id="crm-add-task">+ Add Task</button></div>
      ${open.length ? open.map(row).join('') : '<p class="cell-muted">No open tasks.</p>'}
      ${done.length ? `<div class="card-title" style="margin:16px 0 8px; font-size:13px;">Done</div>${done.map(row).join('')}` : ''}`;
  },

  openTaskForm() {
    const staff = this.assignableStaff();
    const c = this.profile.customer;
    const html = `
      <form id="task-form">
        <div class="field-group"><label class="field-label">Task *</label><input class="field-input" name="title" required maxlength="150" placeholder="e.g. Call about the Birkin restock"></div>
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Due date</label><input class="field-input" type="date" name="due"></div>
          <div class="field-group" style="flex:1;"><label class="field-label">Assigned to</label>
            <select class="field-input" name="assignee"><option value="">Nobody</option>${staff.map((s) => `<option value="${s.id}" ${s.id === (c.assignedId || this.myId()) ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}</select></div>
        </div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-confirm">Add Task</button></div>
      </form>`;
    const overlay = openModal({ title: 'Add Task', bodyHtml: html });
    const form = overlay.querySelector('#task-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = form.querySelector('[name="title"]');
      if (Validate.show(form, [[title, Validate.notes(title.value, 'Task', true, 150)]])) return;
      form.querySelector('[type="submit"]').disabled = true;
      const { error } = await sbClient.from('customer_tasks').insert({
        customer_id: this.profileId, title: title.value.trim(),
        due_date: form.querySelector('[name="due"]').value || null,
        assigned_to: form.querySelector('[name="assignee"]').value || null,
        created_by: this.myId(),
      });
      if (error) { form.querySelector('[type="submit"]').disabled = false; showToast(`Could not add the task: ${error.message}`); return; }
      closeModal();
      this.reloadProfile('Task added.');
    });
  },

  // ------------------------------------------------------------------ Files tab
  tabFiles() {
    const p = this.profile;
    const size = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
    return `
      <div class="toolbar-row" style="margin-bottom:10px;"><span class="card-title">Files</span><button type="button" class="btn-add" id="crm-add-file">+ Upload File</button></div>
      <p class="cell-muted" style="font-size:12.5px; margin-bottom:12px;">Private to CRM users. JPG, PNG, WebP or PDF, up to 10 MB each.</p>
      ${p.files.length ? `<div class="table-scroll"><table class="data-table">
        <thead><tr><th>File</th><th>Type</th><th>Size</th><th>Uploaded</th><th></th></tr></thead>
        <tbody>${p.files.map((f) => `<tr>
          <td><strong>${escapeHtml(f.label)}</strong></td>
          <td>${escapeHtml(f.content_type === 'application/pdf' ? 'PDF' : 'Image')}</td>
          <td>${f.size_bytes ? size(f.size_bytes) : '—'}</td>
          <td style="white-space:nowrap;">${escapeHtml(this.date(f.uploaded_at))} · ${escapeHtml(this.staffName(f.uploaded_by))}</td>
          <td style="white-space:nowrap; text-align:right;">
            <button type="button" class="btn-secondary" style="padding:3px 10px; font-size:12px;" data-view-file="${escapeHtml(f.storage_path)}">View</button>
            ${f.uploaded_by === this.myId() || this.isOwner() ? `<button type="button" class="icon-btn danger" data-delete-file="${f.id}" title="Delete"><i class="fa-solid fa-trash"></i></button>` : ''}
          </td></tr>`).join('')}</tbody></table></div>` : '<p class="cell-muted">No files yet.</p>'}`;
  },

  openFileForm() {
    const html = `
      <form id="file-form">
        <div class="field-group"><label class="field-label">Label *</label><input class="field-input" name="label" required maxlength="120" placeholder="e.g. Valid ID, Receipt for PM-1650"></div>
        <div class="field-group"><label class="field-label">File *</label><input class="field-input" type="file" name="file" required accept="image/jpeg,image/png,image/webp,application/pdf"></div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-confirm">Upload</button></div>
      </form>`;
    const overlay = openModal({ title: 'Upload File', bodyHtml: html });
    const form = overlay.querySelector('#file-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const label = form.querySelector('[name="label"]');
      const input = form.querySelector('[name="file"]');
      const file = input.files[0];
      const problem = !file ? 'Choose a file.' : !CUSTOMER_FILE_TYPES.includes(file.type) ? 'Only JPG, PNG, WebP or PDF files can be uploaded.'
        : file.size > CUSTOMER_FILE_MAX ? 'The file is larger than 10 MB.' : null;
      if (Validate.show(form, [[label, Validate.itemText(label.value, 'Label', true, 120)], [input, problem]])) return;
      const btn = form.querySelector('[type="submit"]');
      btn.disabled = true;
      btn.textContent = 'Uploading…';
      const ext = file.type === 'application/pdf' ? 'pdf' : file.type.split('/')[1].replace('jpeg', 'jpg');
      const path = `${this.profileId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const up = await sbClient.storage.from('customer-files').upload(path, file, { contentType: file.type });
      if (up.error) { btn.disabled = false; btn.textContent = 'Upload'; showToast(`Upload failed: ${up.error.message}`); return; }
      const { error } = await sbClient.from('customer_files').insert({
        customer_id: this.profileId, label: label.value.trim(), storage_path: path,
        content_type: file.type, size_bytes: file.size, uploaded_by: this.myId(),
      });
      if (error) {
        await sbClient.storage.from('customer-files').remove([path]);
        btn.disabled = false; btn.textContent = 'Upload';
        showToast(`Could not save the file: ${error.message}`);
        return;
      }
      closeModal();
      this.reloadProfile('File uploaded.');
    });
  },

  // ------------------------------------------------------------------ Activity tab
  tabActivity() {
    const p = this.profile;
    const c = p.customer;
    const ev = [];
    const add = (at, icon, text) => { if (at) ev.push({ at: new Date(at), icon, text }); };
    add(c.createdAt, 'fa-user-plus', 'Customer profile created');
    p.inquiries.forEach((i) => add(i.created_at, 'fa-comments', `${i.client_role === 'consignor' ? 'Consignment' : 'Buying'} inquiry via ${INQUIRY_CHANNELS[i.inquiry_channel] || i.inquiry_channel}${i.assigned_associate_id ? `, assigned to ${this.staffName(i.assigned_associate_id)}` : ''}`));
    p.sales.forEach((s) => add(s.sold_at, 'fa-bag-shopping', `Bought ${s.consignment_items ? `${s.consignment_items.item_code} ${[s.consignment_items.brand, s.consignment_items.model].filter(Boolean).join(' ')}` : 'an item'} for ${this.peso(s.sale_price)}`));
    p.items.forEach((i) => add(i.created_at, 'fa-box', `Consigned ${i.item_code} ${[i.brand, i.model].filter(Boolean).join(' ')}`));
    p.wishlist.forEach((w) => add(w.created_at, 'fa-heart', `Added to wishlist: ${[w.brand, w.model].filter(Boolean).join(' ')}`));
    p.matches.forEach((m) => {
      const it = m.consignment_items;
      add(m.matched_at, 'fa-bell', `Wishlist match: ${it ? `${it.item_code} ${[it.brand, it.model].filter(Boolean).join(' ')}` : 'an item'}`);
      if (m.status === 'notified') add(m.handled_at, 'fa-circle-check', `Customer told about ${it ? it.item_code : 'a match'} by ${this.staffName(m.handled_by)}`);
    });
    p.notes.forEach((n) => add(n.created_at, 'fa-note-sticky', `Note (${NOTE_CATEGORIES[n.category] || n.category}) by ${this.staffName(n.created_by)}: ${n.note.length > 80 ? `${n.note.slice(0, 80)}…` : n.note}`));
    p.tasks.forEach((t) => {
      add(t.created_at, 'fa-list-check', `Task added: ${t.title}`);
      if (t.done_at) add(t.done_at, 'fa-check', `Task done: ${t.title}`);
    });
    p.contacts.forEach((x) => add(x.contacted_at, 'fa-message', `${CONTACT_CHANNELS[x.channel] || x.channel}: ${x.summary.length > 80 ? `${x.summary.slice(0, 80)}…` : x.summary}`));
    p.files.forEach((f) => add(f.uploaded_at, 'fa-paperclip', `File uploaded: ${f.label}`));
    ev.sort((a, b) => b.at - a.at);
    return `
      <div class="card-title" style="margin-bottom:10px;">Activity</div>
      ${ev.length ? ev.slice(0, 150).map((e) => `
        <div class="feed-item" style="display:flex; gap:10px;">
          <i class="fa-solid ${e.icon}" style="color:var(--chart-blue-med); width:16px; margin-top:3px;"></i>
          <div><div class="feed-desc">${escapeHtml(e.text)}</div><div class="feed-time">${escapeHtml(this.dateTime(e.at.toISOString()))}</div></div>
        </div>`).join('') : '<p class="cell-muted">No activity yet.</p>'}`;
  },

  // ------------------------------------------------------------------ Profile events
  bindProfile() {
    const on = (id, fn) => document.getElementById(id)?.addEventListener('click', fn);
    on('crm-back', () => this.closeProfile());
    if (!this.profile) return;
    document.querySelectorAll('[data-profile-tab]').forEach((b) => b.addEventListener('click', () => {
      this.profileTab = b.dataset.profileTab;
      Router.rerender();
    }));
    on('crm-edit-customer', () => this.openCustomerForm(this.profile.customer));
    on('crm-edit-birthday', () => this.openCustomerForm(this.profile.customer, 'birthday'));
    on('crm-add-wish', () => this.openWishForm(null));
    on('crm-log-contact', () => this.openContactForm());
    on('crm-add-note', () => this.openNoteForm(null));
    on('crm-add-task', () => this.openTaskForm());
    on('crm-add-file', () => this.openFileForm());

    const all = (sel, fn) => document.querySelectorAll(sel).forEach((el) => el.addEventListener('click', () => fn(el)));
    all('[data-edit-wish]', (el) => this.openWishForm(this.profile.wishlist.find((w) => w.id === el.dataset.editWish)));
    all('[data-wish-status]', async (el) => {
      const { error } = await sbClient.from('customer_wishlist').update({ status: el.dataset.wishStatus }).eq('id', el.dataset.wishId);
      if (error) { showToast(`Could not update: ${error.message}`); return; }
      this.reloadProfile({ purchased: 'Marked as purchased.', removed: 'Removed from the wishlist.', waiting: 'Wishlist item reopened.' }[el.dataset.wishStatus]);
      WishlistAlerts.refresh();
    });
    all('[data-match-status]', (el) => this.setMatchStatus(el.dataset.matchId, el.dataset.matchStatus));
    all('[data-edit-note]', (el) => this.openNoteForm(this.profile.notes.find((n) => n.id === el.dataset.editNote)));
    all('[data-delete-note]', (el) => confirmDelete('this note', async () => {
      const { data, error } = await sbClient.from('customer_notes').delete().eq('id', el.dataset.deleteNote).select('id');
      if (error || !data || !data.length) { showToast(error ? error.message : 'Only the author or the owner can delete this note.'); return; }
      this.reloadProfile('Note deleted.');
    }));
    all('[data-delete-contact]', (el) => confirmDelete('this conversation log', async () => {
      const { error } = await sbClient.from('customer_contacts').delete().eq('id', el.dataset.deleteContact);
      if (error) { showToast(error.message); return; }
      this.reloadProfile('Deleted.');
    }));
    document.querySelectorAll('[data-toggle-task]').forEach((el) => el.addEventListener('change', async () => {
      const { error } = await sbClient.from('customer_tasks').update({ status: el.checked ? 'done' : 'open' }).eq('id', el.dataset.toggleTask);
      if (error) { showToast(`Could not update the task: ${error.message}`); el.checked = !el.checked; return; }
      this.reloadProfile(el.checked ? 'Task done.' : 'Task reopened.');
    }));
    all('[data-delete-task]', (el) => confirmDelete('this task', async () => {
      const { error } = await sbClient.from('customer_tasks').delete().eq('id', el.dataset.deleteTask);
      if (error) { showToast(error.message); return; }
      this.reloadProfile('Task deleted.');
    }));
    all('[data-view-file]', async (el) => {
      const win = window.open('', '_blank');
      const { data, error } = await sbClient.storage.from('customer-files').createSignedUrl(el.dataset.viewFile, 120);
      if (error || !data) { if (win) win.close(); showToast('The file could not be opened.'); return; }
      if (win) win.location = data.signedUrl; else window.location.href = data.signedUrl;
    });
    all('[data-delete-file]', (el) => confirmDelete('this file', async () => {
      const f = this.profile.files.find((x) => x.id === el.dataset.deleteFile);
      const { error } = await sbClient.from('customer_files').delete().eq('id', f.id);
      if (error) { showToast(error.message); return; }
      await sbClient.storage.from('customer-files').remove([f.storage_path]);
      this.reloadProfile('File deleted.');
    }));
  },


  async setMatchStatus(matchId, status) {
    const { error } = await sbClient.from('wishlist_matches').update({ status }).eq('id', matchId);
    if (error) { showToast(`Could not update: ${error.message}`); return; }
    if (status === 'notified') {
      const m = this.profile && this.profile.matches.find((x) => x.id === matchId);
      if (m) await sbClient.from('customer_wishlist').update({ status: 'notified' }).eq('id', m.wishlist_id).in('status', ['waiting', 'matched']);
    }
    WishlistAlerts.refresh();
    this.reloadProfile(status === 'notified' ? 'Marked as told. Log the conversation under WhatsApp if you like.' : 'Match dismissed.');
  },

  // ------------------------------------------------------------------ Add / edit customer
  openCustomerForm(existing, focus = null) {
    const c = existing || {};
    const staff = this.assignableStaff();
    const sel = (a, b) => (a === b ? 'selected' : '');
    const html = `
      <form id="customer-form">
        <div class="field-group"><label class="field-label">Full name *</label><input class="field-input" name="name" required value="${escapeHtml(c.name || '')}"></div>
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Phone</label><input class="field-input" name="phone" value="${escapeHtml(c.phone || '')}" placeholder="0917 123 4567"></div>
          <div class="field-group" style="flex:1;"><label class="field-label">Email</label><input class="field-input" name="email" type="email" value="${escapeHtml(c.email || '')}"></div>
        </div>
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Birthday</label><input class="field-input" name="birthday" type="date" max="${new Date().toISOString().slice(0, 10)}" value="${escapeHtml(c.birthday || '')}"></div>
          <div class="field-group" style="flex:1;"><label class="field-label">WhatsApp number</label><input class="field-input" name="whatsapp" value="${escapeHtml(c.whatsapp || '')}" placeholder="Same as phone if blank"></div>
        </div>
        <div class="field-group"><label class="field-label">Address</label><textarea class="field-input" name="address" rows="2">${escapeHtml(c.address || '')}</textarea></div>
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Social media</label>
            <select class="field-input" name="platform"><option value="">—</option>${Object.entries(SOCIAL_PLATFORMS).map(([v, l]) => `<option value="${v}" ${sel(c.socialPlatform, v)}>${l}</option>`).join('')}</select></div>
          <div class="field-group" style="flex:1;"><label class="field-label">Username</label><input class="field-input" name="handle" value="${escapeHtml(c.socialHandle || '')}" placeholder="@username"></div>
        </div>
        <div class="field-group"><label class="field-label">Chat link (Meta Business Suite / Messenger / IG)</label><input class="field-input" name="chat" value="${escapeHtml(c.chatLink || '')}" placeholder="https://business.facebook.com/latest/inbox/…">
          <small class="cell-muted">Open the conversation in Business Suite, copy the link from the address bar and paste it here.</small></div>
        <div style="display:flex; gap:10px;">
          <div class="field-group" style="flex:1;"><label class="field-label">Customer type</label>
            <select class="field-input" name="type">${Object.entries(CUSTOMER_TYPES).map(([v, l]) => `<option value="${v}" ${sel(c.type || 'buyer', v)}>${l}</option>`).join('')}</select></div>
          <div class="field-group" style="flex:1;"><label class="field-label">VIP tier</label>
            <select class="field-input" name="vip"><option value="">Automatic (from spend)</option>${VIP_TIERS.map((t) => `<option ${sel(c.vipOverride, t)}>${t}</option>`).join('')}</select></div>
        </div>
        <div class="field-group"><label class="field-label">Assigned to</label>
          <select class="field-input" name="assigned"><option value="">Unassigned</option>${staff.map((s) => `<option value="${s.id}" ${sel(c.assignedId, s.id)}>${escapeHtml(s.name)}</option>`).join('')}</select></div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-confirm">${existing ? 'Save Changes' : 'Add Customer'}</button></div>
      </form>`;
    const overlay = openModal({ title: existing ? 'Edit Customer Profile' : 'Add Customer', bodyHtml: html });
    const form = overlay.querySelector('#customer-form');
    if (focus) form.querySelector(`[name="${focus}"]`)?.focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = (n) => form.querySelector(`[name="${n}"]`);
      const t = (n) => f(n).value.trim();
      const phone = Validate.normalizePhone(t('phone'));
      const wa = Validate.normalizePhone(t('whatsapp'));
      const bday = t('birthday');
      if (Validate.show(form, [
        [f('name'), Validate.personName(t('name'), 'Full name')],
        [f('phone'), Validate.phone(phone)],
        [f('email'), Validate.email(t('email'))],
        [f('whatsapp'), Validate.phone(wa, 'WhatsApp number')],
        [f('birthday'), bday && (bday > new Date().toISOString().slice(0, 10) || bday < '1900-01-01') ? 'Enter a real birthday (not in the future).' : null],
        [f('address'), t('address') && (t('address').length < 5 || t('address').length > 300) ? 'Address must be 5 to 300 characters.' : null],
        [f('handle'), t('handle') && (t('handle').length < 2 || t('handle').length > 100) ? 'Username must be 2 to 100 characters.' : null],
        [f('chat'), t('chat') && (!/^https:\/\/\S+$/.test(t('chat')) || t('chat').length > 500) ? 'Paste the full link starting with https://' : null],
      ])) return;
      const row = {
        full_name: t('name'), phone: phone || null, email: t('email') || null, birthday: bday || null,
        whatsapp_number: wa || null, address: t('address') || null, social_platform: t('platform') || null,
        social_handle: t('handle') || null, chat_link: t('chat') || null, customer_type: t('type'),
        vip_tier_override: t('vip') || null, assigned_associate_id: t('assigned') || null,
      };
      const btn = form.querySelector('[type="submit"]');
      btn.disabled = true;
      const { data, error } = existing
        ? await sbClient.from('customers').update(row).eq('id', existing.id).select('id')
        : await sbClient.from('customers').insert({ ...row, source_channel: 'walk_in', created_by: this.myId() }).select('id');
      if (error || !data || !data.length) {
        btn.disabled = false;
        showToast(error ? `Could not save: ${error.message}` : 'You do not have permission to change this customer.');
        return;
      }
      closeModal();
      try { await DataStore.loadCustomers(); } catch (err) { console.error(err); }
      if (existing) this.reloadProfile('Profile saved.');
      else { showToast('Customer added.'); this.openProfile(data[0].id); }
    });
  },

  // ================================================================== INQUIRIES (formerly Client Assignment)
  inquiryStatusBadge(status) {
    const map = { pending: ['Pending', 'info'], assigned: ['Assigned', 'warning'], resolved: ['Resolved', 'success'] };
    const [label, tone] = map[status] || ['Unknown', 'info'];
    return badge(label, tone);
  },
  transactionResultCell(result, role) {
    if (result === 'none' || !result) return '<span class="cell-muted">-</span>';
    if (role === 'consignor') return result === 'purchased' ? badge('Consigned', 'success') : badge('Did Not Consign', 'danger');
    return result === 'purchased' ? badge('Purchased', 'success') : badge('No Purchase', 'danger');
  },
  associateStatusBadge(status) {
    return status === 'assigned' ? badge('Assigned', 'warning') : badge('Available', 'success');
  },

  renderAssignedClients(a) {
    const names = a.assignedClients || [];
    if (!names.length) return '<span class="cell-muted">-</span>';
    const shown = names.slice(0, 1).map((n) => escapeHtml(n)).join(', ');
    const extra = names.length - 1;
    return extra > 0
      ? `${shown}, <button type="button" class="assoc-clients-more" data-view-clients="${escapeHtml(a.id)}">+${extra} more</button>`
      : shown;
  },

  openClientsModal(associateId) {
    const a = DB.salesAssociates.find((x) => x.id === associateId);
    if (!a) return;
    const names = a.assignedClients || [];
    const html = `
      <p style="margin-bottom:12px; font-size:13.5px;"><strong>${escapeHtml(a.associateName)}</strong> &middot; ${names.length} assigned client${names.length === 1 ? '' : 's'}</p>
      <div class="assoc-clients-modal-list">
        ${names.map((n) => `<div class="feed-item">${escapeHtml(n)}</div>`).join('')}
      </div>`;
    openModal({ title: 'Clients', bodyHtml: html });
  },

  inquiryFiltersActive() {
    return !!(this.searchKeyword || this.filterRange || this.inqStatus || this.inqRole || this.inqSource || this.inqAssigned || this.inqResult || this.inqVip !== 'all');
  },

  filterAndSortInquiries(items) {
    let list = [...items];
    if (this.searchKeyword) {
      const kw = this.searchKeyword.toLowerCase();
      list = list.filter(i =>
        String(i.clientName || '').toLowerCase().includes(kw) ||
        String(i.phone || '').includes(kw) ||
        String(i.email || '').toLowerCase().includes(kw) ||
        String(i.clientType || '').toLowerCase().includes(kw) ||
        String(i.clientRole || '').toLowerCase().includes(kw) ||
        String(i.inquirySource || '').toLowerCase().includes(kw) ||
        String(i.assignedName || '').toLowerCase().includes(kw)
      );
    }
    const range = resolveDateRange(this.filterRange, 'day', 'all');
    if (range.start) list = list.filter((i) => inDateRange(i.createdAt ? new Date(i.createdAt) : null, range));
    if (this.inqStatus) list = list.filter((i) => this.inqStatus.includes(i.inquiryStatus));
    if (this.inqRole) list = list.filter((i) => this.inqRole.includes(i.clientRoleValue));
    if (this.inqSource) list = list.filter((i) => this.inqSource.includes(i.channel));
    if (this.inqAssigned) list = list.filter((i) => this.inqAssigned.includes(i.assignedId || 'none'));
    if (this.inqResult) list = list.filter((i) => this.inqResult.includes(i.transactionResult || 'none'));
    if (this.inqVip === 'vip') list = list.filter((i) => i.isVip);
    else if (this.inqVip === 'regular') list = list.filter((i) => !i.isVip);
    if (this.sortBy === 'alphabetical') list.sort((a, b) => (a.clientName || '').localeCompare(b.clientName || ''));
    else if (this.sortBy === 'oldest') list.sort((a, b) => a.no - b.no);
    else list.sort((a, b) => b.no - a.no);
    return list;
  },
    renderInquiries() {
    const allInquiries = this.filterAndSortInquiries(DB.clientInquiries);
    const inquiryPages = Math.max(1, Math.ceil(allInquiries.length / this.inquiryPageSize));
    this.inquiryPage = Math.min(Math.max(1, this.inquiryPage), inquiryPages);
    const inquiryStart = (this.inquiryPage - 1) * this.inquiryPageSize;
    const inquiries = allInquiries.slice(inquiryStart, inquiryStart + this.inquiryPageSize);
    const associates = DB.salesAssociates;
    const canWrite = this.canWrite();
    const crm = this.isCrmUser();
    const assignedItems = [{ value: 'none', label: 'Unassigned' }, ...associates.map((a) => ({ value: a.id, label: a.associateName }))];
    const seenNoAssoc = new Set(associates.map((a) => a.id));
    DB.clientInquiries.forEach((i) => { if (i.assignedId && !seenNoAssoc.has(i.assignedId)) { seenNoAssoc.add(i.assignedId); assignedItems.push({ value: i.assignedId, label: i.assignedName }); } });

    return `
      <div class="filter-toolbar-row" style="margin-bottom:14px;">
        <div class="filter-controls-group">
          ${renderUniversalSearchBar('clients-search-input', 'Search name, phone, source…')}
          ${renderDateRangeFilter('clients-date-filter', { label: 'Inquiry Date', value: this.filterRange })}
          ${renderTreeFilter('inq-status', { label: 'Status', items: [['pending', 'Pending'], ['assigned', 'Assigned'], ['resolved', 'Resolved']].map(([value, label]) => ({ value, label })), selected: this.inqStatus, search: false })}
          ${renderTreeFilter('inq-role', { label: 'Role', items: [['buyer', 'Buyer'], ['consignor', 'Consignor']].map(([value, label]) => ({ value, label })), selected: this.inqRole, search: false })}
          ${renderTreeFilter('inq-source', { label: 'Source', items: Object.entries(INQUIRY_CHANNELS).map(([value, label]) => ({ value, label })), selected: this.inqSource, search: false })}
          ${renderTreeFilter('inq-assigned', { label: 'Assigned To', items: assignedItems, selected: this.inqAssigned, searchPlaceholder: 'Search staff' })}
          ${renderTreeFilter('inq-result', { label: 'Result', items: [['none', 'No result yet'], ['purchased', 'Purchased / Consigned'], ['no_purchase', 'No Purchase / Did Not Consign']].map(([value, label]) => ({ value, label })), selected: this.inqResult, search: false })}
          ${renderTreeFilter('inq-vip', { label: 'VIP', items: [['all', 'All'], ['vip', 'VIP only'], ['regular', 'Non-VIP']].map(([value, label]) => ({ value, label })), selected: this.inqVip, single: true, defaultValue: 'all', search: false })}
          ${renderTreeFilter('clients-sort', {
            label: 'Sort',
            items: [['recently', 'Recently Added'], ['oldest', 'Oldest First'], ['alphabetical', 'Name A-Z']]
              .map(([value, label]) => ({ value, label })),
            selected: this.sortBy,
            single: true,
            defaultValue: 'recently',
            search: false,
          })}
          ${this.inquiryFiltersActive() ? '<button type="button" class="btn-secondary" id="inq-reset" style="padding:6px 14px; font-size:12.5px;">Reset Filters</button>' : ''}
        </div>
      </div>

      <div class="section-grid">
        <div class="chart-card col-wide">
          <div class="toolbar-row" style="margin-bottom:12px;">
            <span class="card-title">Client Inquiries${this.inquiryFiltersActive() ? ` <span class="cell-muted" style="font-weight:500; font-size:12.5px;">· ${allInquiries.length.toLocaleString()} shown</span>` : ''}</span>
            ${canWrite ? '<button class="btn-add" id="btn-add-inquiry">+ Add Inquiry</button>' : ''}
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="text-align: center;">No.</th>
                  <th style="text-align: center;">Client Name</th>
                  <th style="text-align: center;">Type</th>
                  <th style="text-align: center;">Role</th>
                  <th style="text-align: center;">Status</th>
                  <th style="text-align: center;">Source</th>
                  <th style="text-align: center;">Assigned To</th>
                  <th style="text-align: center;">Result</th>
                  ${canWrite ? '<th style="text-align: center;">Actions</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${inquiries.length === 0 ? `<tr><td colspan="${canWrite ? 9 : 8}" class="cell-center cell-muted" style="padding:18px; text-align: center;">${DB.clientInquiries.length === 0 ? 'No inquiries yet.' : 'No inquiries match your search or filters.'}</td></tr>` :
                  inquiries.map((i) => `
                  <tr style="text-align: center; vertical-align: middle;">
                    <td style="text-align: center; vertical-align: middle;">${i.no}</td>
                    <td class="cell-bold" style="text-align: center; vertical-align: middle;"><span style="display: inline-flex; align-items: center; justify-content: center; gap: 5px; white-space: nowrap;">${i.isVip ? '<span title="VIP client" style="color:#b8860b;">★</span>' : ''}${crm && i.customerId ? `<button type="button" class="help-link crm-name-link" data-open-customer="${i.customerId}" title="Open customer profile">${escapeHtml(i.clientName)}</button>` : `<span>${escapeHtml(i.clientName)}</span>`}</span></td>
                    <td class="cell-center" style="text-align: center; vertical-align: middle; white-space: nowrap;">${escapeHtml(i.clientType)}</td>
                    <td class="cell-center" style="text-align: center; vertical-align: middle;">${escapeHtml(i.clientRole)}</td>
                    <td class="cell-center" style="text-align: center; vertical-align: middle;">${this.inquiryStatusBadge(i.inquiryStatus)}</td>
                    <td class="cell-center" style="text-align: center; vertical-align: middle;">${escapeHtml(i.inquirySource)}</td>
                    <td class="${i.assignedName ? '' : 'cell-muted'}" style="text-align: center; vertical-align: middle; white-space: nowrap;">${i.assignedName ? escapeHtml(i.assignedName) : 'Unassigned'}</td>
                    <td class="cell-center" style="text-align: center; vertical-align: middle;">${this.transactionResultCell(i.transactionResult, i.clientRoleValue)}</td>
                    ${canWrite ? `<td style="text-align: center; vertical-align: middle;"><div class="row-actions" style="justify-content: center;">
                        <button class="icon-btn" data-edit-inquiry="${escapeHtml(i.id)}" title="Edit">
                          <i class="fa-solid fa-pen"></i>
                        </button>
                    </div></td>` : ''}
                  </tr>`).join('')}
                ${fillerRows(inquiries.length, this.inquiryPageSize, canWrite ? 9 : 8, inquiryPages)}
              </tbody>
            </table>
          </div>
          ${inquiryPages > 1 ? `<div class="pagination" id="clients-pagination">${renderPaginationButtons(this.inquiryPage, inquiryPages)}</div>` : ''}
          ${DB.inquiryCount > DB.clientInquiries.length ? `<p class="cell-muted" style="font-size:12px; margin-top:6px;">Showing the latest ${DB.clientInquiries.length.toLocaleString()} of ${DB.inquiryCount.toLocaleString()} inquiries.</p>` : ''}
        </div>

        <div class="chart-card col-narrow">
          <div class="toolbar-row" style="margin-bottom:12px;">
            <span class="card-title">Sales Associates</span>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="text-align: center;">Name</th>
                  <th style="text-align: center;">Status</th>
                  <th style="text-align: center;">Client</th>
                  <th style="text-align: center;" title="Open inquiries / open consignments">Workload</th>
                </tr>
              </thead>
              <tbody>
                ${associates.length === 0 ? '<tr><td colspan="4" class="cell-center cell-muted" style="padding:18px; text-align: center;">No active sales associates.</td></tr>' :
                  associates.map((a) => `
                  <tr style="text-align: center; vertical-align: middle;">
                    <td class="cell-bold" style="text-align: center; vertical-align: middle; white-space: nowrap;">${escapeHtml(a.associateName)}</td>
                    <td class="cell-center" style="text-align: center; vertical-align: middle;">${this.associateStatusBadge(a.status)}</td>
                    <td style="text-align: center; vertical-align: middle;">${this.renderAssignedClients(a)}</td>
                    <td style="text-align: center; vertical-align: middle; white-space: nowrap;">${a.openInquiries} inq · ${a.openConsignments} cons</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="section-grid">
        ${canWrite ? `
        <div class="card col-narrow">
          <div class="card-title" style="margin-bottom:16px;">Quick Actions</div>
          <button class="quick-action-btn" id="btn-quick-walkin">+ Add Walk In Client</button>
          <button class="quick-action-btn" id="btn-quick-online">+ Add Online Inquiry</button>
        </div>` : ''}
        <div class="chart-card col-wide">
          <div class="activity-card-header">
            <div class="card-title">Recent Assignment Activity</div>
          </div>
          <div id="activity-body">${this.activityBodyHtml()}</div>
        </div>
      </div>
    `;
  },

  bindInquiries() {
    const searchInput = document.getElementById('clients-search-input');
    if (searchInput) {
      searchInput.value = this.searchKeyword;
      searchInput.addEventListener('input', debounce((e) => {
        this.searchKeyword = e.target.value;
        this.inquiryPage = 1;
        Router.rerender();
        const newInput = document.getElementById('clients-search-input');
        if (newInput) { newInput.focus(); newInput.setSelectionRange(newInput.value.length, newInput.value.length); }
      }, 300));
    }

    const apply = (key) => (value) => { this[key] = value; this.inquiryPage = 1; Router.rerender(); };
    bindTreeFilter('clients-sort', apply('sortBy'));
    bindTreeFilter('inq-status', apply('inqStatus'));
    bindTreeFilter('inq-role', apply('inqRole'));
    bindTreeFilter('inq-source', apply('inqSource'));
    bindTreeFilter('inq-assigned', apply('inqAssigned'));
    bindTreeFilter('inq-result', apply('inqResult'));
    bindTreeFilter('inq-vip', apply('inqVip'));
    bindDateRangeFilter('clients-date-filter', apply('filterRange'));
    document.getElementById('inq-reset')?.addEventListener('click', () => {
      Object.assign(this, { searchKeyword: '', filterRange: null, inqStatus: null, inqRole: null, inqSource: null, inqAssigned: null, inqResult: null, inqVip: 'all', inquiryPage: 1 });
      Router.rerender();
    });

    document.getElementById('clients-pagination')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      this.inquiryPage = parseInt(btn.dataset.page, 10);
      Router.rerender();
    });

    this.bindActivityPager();
    this.bindOpenCustomer(document);

    document.querySelectorAll('[data-view-clients]').forEach((btn) => {
      btn.addEventListener('click', () => this.openClientsModal(btn.dataset.viewClients));
    });

    if (!this.canWrite()) return;

    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    on('btn-add-inquiry', () => this.openInquiryForm(null));
    on('btn-quick-walkin', () => this.openInquiryForm(null, 'walk_in'));
    on('btn-quick-online', () => this.openInquiryForm(null, 'website'));

    document.querySelectorAll('[data-edit-inquiry]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = DB.clientInquiries.find((i) => i.id === btn.dataset.editInquiry);
        if (item) this.openInquiryForm(item);
      });
    });
  },

  activityBodyHtml() {
    const list = DB.assignmentActivity;
    const totalPages = Math.max(1, Math.ceil(list.length / this.activityPageSize));
    this.activityPage = Math.min(Math.max(1, this.activityPage), totalPages);
    const start = (this.activityPage - 1) * this.activityPageSize;
    const items = list.slice(start, start + this.activityPageSize);
    return `
      <div class="activity-feed-list${totalPages > 1 ? ' paged' : ''}">
        ${items.map((a) => `
          <div class="feed-item">
            <div class="feed-desc">${escapeHtml(a.description)}</div>
            <div class="feed-time">${escapeHtml(a.timestamp)}</div>
          </div>`).join('') || '<p class="cell-muted">No activity yet.</p>'}
      </div>
      ${totalPages > 1 ? `<div class="pagination pager-compact">${renderPaginationButtons(this.activityPage, totalPages)}</div>` : ''}`;
  },

  bindActivityPager() {
    const box = document.getElementById('activity-body');
    if (!box) return;
    box.querySelector('.pagination')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      this.activityPage = parseInt(btn.dataset.page, 10);
      box.innerHTML = this.activityBodyHtml();
      this.bindActivityPager();
    });
  },

  openInquiryForm(existing, initialChannel) {
    const isEdit = !!existing;
    const resolved = isEdit && existing.inquiryStatus === 'resolved';
    const sel = (cond) => (cond ? 'selected' : '');
    const channelValue = existing?.channel || initialChannel || 'walk_in';
    const crm = this.isCrmUser();

    const associateOptions = [];
    if (!isEdit) associateOptions.push(['', 'Automatic (least busy associate)']);
    else if (!existing.assignedId) associateOptions.push(['', 'Unassigned']);
    const known = new Set(DB.salesAssociates.map((a) => a.id));
    if (isEdit && existing.assignedId && !known.has(existing.assignedId)) {
      associateOptions.push([existing.assignedId, existing.assignedName]);
    }
    for (const a of DB.salesAssociates) {
      associateOptions.push([a.id, `${a.associateName} (${a.openInquiries + a.openConsignments} open)`]);
    }
    const currentAssignee = existing?.assignedId || '';

    const statusOptions = [];
    if (isEdit) {
      if (existing.inquiryStatus === 'pending') statusOptions.push(['pending', 'Pending']);
      statusOptions.push(['assigned', 'Assigned'], ['resolved', 'Resolved']);
    }

    const html = `
      <form id="inquiry-form">
        <div class="field-group"><label class="field-label">Client Name</label><input class="field-input" name="clientName" required value="${escapeHtml(existing?.clientName || '')}"></div>
        <div class="field-group"><label class="field-label">Phone</label><input class="field-input" name="phone" value="${escapeHtml(existing?.phone || '')}"></div>
        <div class="field-group"><label class="field-label">Email</label><input class="field-input" name="email" type="email" value="${escapeHtml(existing?.email || '')}"></div>
        <div class="field-group"><label class="field-label">Client Role</label>
          <select class="field-input" name="clientRole">
            <option value="buyer" ${sel((existing?.clientRoleValue || 'buyer') === 'buyer')}>Buyer</option>
            <option value="consignor" ${sel(existing?.clientRoleValue === 'consignor')}>Consignor</option>
          </select>
        </div>
        <div class="field-group"><label class="field-label">Inquiry Source</label>
          <select class="field-input" name="channel">
            ${Object.entries(INQUIRY_CHANNELS).map(([v, l]) => `<option value="${v}" ${sel(channelValue === v)}>${l}</option>`).join('')}
          </select>
        </div>
        <div class="field-group"><label class="field-label"><input type="checkbox" name="isVip" ${existing?.isVip ? 'checked' : ''}> VIP client</label></div>
        <div class="field-group"><label class="field-label">Assigned Associate</label>
          <select class="field-input" name="associate" ${resolved ? 'disabled' : ''}>
            ${associateOptions.map(([v, l]) => `<option value="${escapeHtml(v)}" ${sel(v === currentAssignee)}>${escapeHtml(l)}</option>`).join('')}
          </select>
        </div>
        ${!isEdit && crm ? `
        <fieldset class="crm-inquiry-wish" data-wish-box>
          <legend>Looking for (adds to the customer's wishlist)</legend>
          <div style="display:flex; gap:10px;">
            <div class="field-group" style="flex:1;"><label class="field-label">Brand</label><input class="field-input" name="wishBrand" placeholder="e.g. Hermes"></div>
            <div class="field-group" style="flex:1;"><label class="field-label">Model</label><input class="field-input" name="wishModel" placeholder="e.g. Kelly 25"></div>
          </div>
          <div class="field-group"><label class="field-label">Budget up to (₱)</label><input class="field-input" name="wishBudget" inputmode="numeric" placeholder="Optional"></div>
          <small class="cell-muted">Leave blank if the client is not looking for a specific item. You'll get a bell alert when a match arrives at the store.</small>
        </fieldset>` : ''}
        ${isEdit ? `
        <div class="field-group"><label class="field-label">Inquiry Status</label>
          <select class="field-input" name="inquiryStatus" ${resolved ? 'disabled' : ''}>
            ${resolved ? '<option value="resolved" selected>Resolved</option>' :
              statusOptions.map(([v, l]) => `<option value="${v}" ${sel(existing.inquiryStatus === v)}>${l}</option>`).join('')}
          </select>
          ${resolved ? '<small class="cell-muted">A resolved inquiry cannot be reopened.</small>' : ''}
        </div>
        <div class="field-group"><label class="field-label">Transaction Result</label>
          <select class="field-input" name="transactionResult">
            ${[['none', 'None'], ['no_purchase', 'No Purchase / Did Not Consign'], ['purchased', 'Purchased / Consigned']].map(([v, l]) => `<option value="${v}" ${sel(existing.transactionResult === v)}>${l}</option>`).join('')}
          </select>
        </div>` : ''}
        <div class="modal-actions">
          <button type="button" class="btn-secondary" data-close-modal>Cancel</button>
          <button type="submit" class="btn-confirm">${isEdit ? 'Save Changes' : 'Add Inquiry'}</button>
        </div>
      </form>`;
    const overlay = openModal({ title: isEdit ? 'Edit Client Inquiry' : 'Add Client Inquiry', bodyHtml: html });
    overlay.querySelector('[data-close-modal]').addEventListener('click', closeModal);
    const form = overlay.querySelector('#inquiry-form');
    bindAmountInput(form.querySelector('[name="wishBudget"]'));
    const wishBox = form.querySelector('[data-wish-box]');
    const roleSel = form.querySelector('[name="clientRole"]');
    const syncWish = () => { if (wishBox) wishBox.hidden = roleSel.value !== 'buyer'; };
    roleSel.addEventListener('change', syncWish);
    syncWish();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      const ok = await this.saveInquiry(existing, new FormData(form), form);
      if (ok) {
        closeModal();
      } else {
        submit.disabled = false;
      }
    });
  },

  /** Saves a new or edited inquiry. Returns true on success. */
  async saveInquiry(existing, fd, form) {
    const text = (k) => String(fd.get(k) || '').trim();
    const name = text('clientName');
    const phone = Validate.normalizePhone(text('phone'));
    const field = (n) => form.querySelector(`[name="${n}"]`);
    const wantsWish = !existing && text('clientRole') === 'buyer' && (text('wishBrand') || text('wishModel') || text('wishBudget'));
    const budget = amountDigits(text('wishBudget'));
    const checks = [
      [field('clientName'), Validate.personName(name, 'Client name')],
      [field('phone'), Validate.phone(phone)],
      [field('email'), Validate.email(text('email'))],
    ];
    if (wantsWish) {
      checks.push(
        [field('wishBrand'), Validate.itemText(text('wishBrand'), 'Brand', true, 60)],
        [field('wishModel'), Validate.itemText(text('wishModel'), 'Model', false, 120)],
        [field('wishBudget'), Validate.amount(budget, 'Budget', false)],
      );
    }
    if (Validate.show(form, checks)) return false;

    let wishNote = '';
    try {
      if (!existing) {
        const row = {
          client_name: name,
          client_phone: phone || null,
          client_email: text('email') || null,
          client_role: text('clientRole') || 'buyer',
          inquiry_channel: text('channel') || 'walk_in',
          is_vip: fd.get('isVip') === 'on',
          created_by: Session.currentUser.uid,
        };
        if (text('associate')) row.assigned_associate_id = text('associate');
        const { data, error } = await sbClient.from('inquiries').insert(row).select('id, customer_id');
        if (error) throw error;
        const saved = data && data[0];
        if (wantsWish && saved && saved.customer_id) {
          const w = await sbClient.from('customer_wishlist').insert({
            customer_id: saved.customer_id, inquiry_id: saved.id, brand: text('wishBrand'),
            model: text('wishModel') || null, max_budget: budget ? Number(budget) : null,
          });
          wishNote = w.error ? ' The wishlist item could not be saved; add it from the customer profile.' : ' Added to the customer\'s wishlist.';
        }
      } else {
        const changes = {};
        const setIf = (col, val, old) => { if (val !== old) changes[col] = val; };
        setIf('client_name', name, existing.clientName);
        setIf('client_phone', phone || null, existing.phone || null);
        setIf('client_email', text('email') || null, existing.email || null);
        setIf('client_role', text('clientRole'), existing.clientRoleValue);
        setIf('inquiry_channel', text('channel'), existing.channel);
        setIf('is_vip', fd.get('isVip') === 'on', existing.isVip);
        setIf('transaction_result', text('transactionResult') || existing.transactionResult, existing.transactionResult);
        if (existing.inquiryStatus !== 'resolved') {
          const assignee = text('associate');
          if (assignee && assignee !== (existing.assignedId || '')) changes.assigned_associate_id = assignee;
          const status = text('inquiryStatus');
          if (status && status !== existing.inquiryStatus) changes.inquiry_status = status;
        }
        if (Object.keys(changes).length === 0) { showToast('No changes to save.'); return true; }

        const { data, error } = await sbClient.from('inquiries').update(changes).eq('id', existing.id).select('id');
        if (error) throw error;
        if (!data || data.length === 0) throw new Error('You do not have permission to change this inquiry.');
      }
    } catch (err) {
      console.error('Saving inquiry failed:', err);
      showToast(`Could not save the inquiry: ${err.message || 'unknown error'}`);
      return false;
    }

    showToast((existing ? 'Inquiry updated.' : 'Inquiry added.') + wishNote);
    try { await DataStore.loadClients(); } catch (err) { console.error(err); showToast('Saved, but the list could not be refreshed. Reload the page.'); }
    if (wishNote) WishlistAlerts.refresh();
    Router.rerender();
    return true;
  },
};

/**
 * Wishlist alerts in the notification bell.
 * Shows new wishlist matches to: the customer's assigned associate (or every CRM user when nobody is assigned),
 * managers and the owner. Refreshes every 60 seconds and when the tab becomes active again.
 */
const WishlistAlerts = {
  REFRESH_MS: 60000,
  LIMIT: 30,
  timer: null,
  loading: false,
  lastSeen: null,

  enabled() {
    const role = Session.currentUser && Session.currentUser.role;
    return CRM_ROLES.includes(role) && Session.canAccess('clients');
  },

  start() {
    clearInterval(this.timer);
    this.lastSeen = null;
    TicketBell.setWishlist([]);
    if (!this.enabled()) return;
    this.refresh();
    this.timer = setInterval(() => { if (!document.hidden) this.refresh(); }, this.REFRESH_MS);
    if (!this.boundVisibility) {
      this.boundVisibility = true;
      document.addEventListener('visibilitychange', () => { if (!document.hidden && this.enabled()) this.refresh(); });
    }
  },

  async refresh() {
    if (!this.enabled() || this.loading) return;
    this.loading = true;
    try {
      const { data, error } = await sbClient.from('wishlist_matches')
        .select('id, matched_at, customer_id, customers(full_name, assigned_associate_id), customer_wishlist(brand, model), consignment_items(item_code, brand, model, current_stage)')
        .eq('status', 'new')
        .order('matched_at', { ascending: false })
        .limit(this.LIMIT);
      if (error) throw error;
      const me = Session.currentUser.uid;
      const isLead = ['manager', 'superAdmin'].includes(Session.currentUser.role);
      const mine = (data || []).filter((m) => isLead || !m.customers || !m.customers.assigned_associate_id || m.customers.assigned_associate_id === me);
      const list = mine.map((m) => {
        const it = m.consignment_items || {};
        const arrived = it.current_stage && it.current_stage !== 'publish_item';
        return {
          id: m.id,
          customerId: m.customer_id,
          text: `${it.item_code || 'An item'} ${[it.brand, it.model].filter(Boolean).join(' ')} ${arrived ? 'just arrived' : 'is available'}: matches ${m.customers ? m.customers.full_name : 'a customer'}'s wishlist.`,
          at: m.matched_at,
        };
      });
      if (this.lastSeen) {
        const fresh = list.filter((a) => new Date(a.at) > this.lastSeen);
        if (fresh.length === 1) showToast(`Wishlist match: ${fresh[0].text}`);
        else if (fresh.length > 1) showToast(`${fresh.length} new wishlist matches.`);
      }
      this.lastSeen = list.reduce((max, a) => (new Date(a.at) > max ? new Date(a.at) : max), this.lastSeen || new Date(0));
      TicketBell.setWishlist(list);
    } catch (err) {
      console.error('Loading wishlist alerts failed:', err);
    } finally {
      this.loading = false;
    }
  },
};