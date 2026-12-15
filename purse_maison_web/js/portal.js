/**
 * Customer pages (portal.html), separate from the staff system:
 *   portal.html (or /consign)        Consign With Us: inquiry form with photos and optional payout details
 *   portal.html#sign=<code>          Consignment Agreement: details, ID photo, 17 terms (signed in person); opened from the Track page
 *   portal.html#track=<code>         Track My Items: status, contract days, payout, certificate, proof of payment
 *   portal.html#track                Email me my tracking link
 *
 * Everything goes through the customer-portal Edge Function. This page never talks to the database directly,
 * and files go to storage through one-time signed upload links that the function hands out.
 */
(function () {
  const CFG = (typeof PM_CONFIG !== 'undefined' && PM_CONFIG) || {};
  const FN_URL = `${CFG.SUPABASE_URL}/functions/v1/customer-portal`;
  const app = document.getElementById('pt-app');

  const ERRORS = {
    invalid_link: 'This link is not valid. Please ask Purse Maison to send you a new one.',
    link_cancelled: 'This link was cancelled. Please ask Purse Maison to send you a new one.',
    already_signed: 'This agreement has already been signed. Thank you!',
    link_expired: 'This link has expired. Please ask Purse Maison to send you a new one.',
    link_locked: 'This link was locked after too many wrong attempts. Please ask Purse Maison to send you a new one.',
    try_later: 'Too many wrong attempts. Please try again in 30 minutes.',
    wrong_phone: "Those digits don't match the mobile number we have on file.",
    too_many: 'Too many attempts from this device. Please try again later.',
    bot_check: 'Please complete the security check and try again.',
    invalid_details: 'Some details could not be accepted. Please check your name, mobile number, email and the amounts.',
    consent_required: 'Please tick the box to agree before continuing.',
    contact_required: 'Please enter your mobile number and email.',
    need_photos: 'Please add at least 3 photos of your item.',
    bad_file: 'Only JPG, PNG or WebP photos (and PDF for documents) can be uploaded.',
    name_mismatch: 'Please type your full name exactly as shown on the agreement.',
    signature_missing: 'Your signature could not be saved. Please sign again.',
    id_missing: 'Please upload a photo of your valid ID.',
    payment_not_requested: 'The authentication fee for this item has not been requested yet.',
    item_not_found: 'That item could not be found.',
    no_certificate: 'The certificate is not available yet.',
    bad_reference: 'The payment reference can only have letters, numbers, hyphens (-) and slashes (/).',
    upload_closed: 'Photos can no longer be added online. Please send them to Purse Maison directly.',
    file_missing: 'A file did not finish uploading. Please try again.',
    booking_closed: 'Appointments can only be booked once your item is approved.',
    sign_first: 'Please fill out your consignment agreement first, then book your appointment.',
    agreement_not_ready: 'Your agreement is not ready yet. Purse Maison will let you know once your item is approved.',
    too_late_to_change: 'Your appointment is less than 24 hours away and can no longer be changed online. Please message Purse Maison.',
    bad_method: 'Choose how you will bring or send your item.',
    bad_date: 'Choose a date from tomorrow up to 14 days ahead.',
    outside_hours: 'Choose a time within showroom hours on the hour or half hour: Mon–Sat 10:00 AM–6:00 PM, Sun 1:00 PM–6:00 PM.',
    slot_full: 'That hour is fully booked. Please choose another time.',
    server: 'Something went wrong on our side. Please try again in a few minutes.',
    network: 'We could not reach Purse Maison. Check your internet connection and try again.',
  };
  const METHODS = [['walk_in', 'Walk-in'], ['drop_off', 'Drop-off'], ['pickup', 'Pickup'], ['courier', 'Courier']];
  const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', weekday: 'short', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
  /** yyyy-mm-ddThh:mm in Manila time, for the date and time picker limits. */
  const manilaInput = (d) => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 16);
  const CONDITIONS = [['brand_new', 'Brand new (with tags)'], ['unused', 'Unused'], ['like_new', 'Like new'], ['excellent', 'Excellent'],
    ['very_good', 'Very good'], ['good', 'Good'], ['fair', 'Fair']];
  const CATEGORIES = ['Handbag', 'Shoulder Bag', 'Tote', 'Crossbody', 'Backpack', 'Clutch', 'Travel Bag', 'Small Leather Goods', 'Wallet', 'Shoes', 'Belt', 'Accessory'];
  const INCLUSIONS = ['Paper bag', 'Box', 'Dust bag', 'Ribbon', 'Lock & keys', 'Strap', 'Receipt', 'Authenticity card', 'Care booklet'];
  const SOURCES = [['instagram', 'Instagram'], ['facebook', 'Facebook'], ['tiktok', 'TikTok'], ['messenger', 'Messenger'],
    ['whatsapp', 'WhatsApp'], ['website', 'Website'], ['email', 'Email'], ['walk_in', 'Friend or store visit']];
  const PAYOUTS = [['bank', 'Bank transfer'], ['gcash', 'GCash'], ['maya', 'Maya']];
  const NAME_RE = /^[A-Za-zÀ-ÖØ-öø-ÿĀ-ž][A-Za-zÀ-ÖØ-öø-ÿĀ-ž .'’-]{1,99}$/;
  const ITEM_RE = /^[0-9A-Za-zÀ-ÖØ-öø-ÿĀ-ž &.,'’()/+#;:!–-]{1,150}$/;

  // ------------------------------------------------------------------ helpers
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const peso = (n) => (n == null || n === '' ? '—' : `₱${Math.round(Number(n)).toLocaleString('en-PH')}`);
  const date = (iso) => (iso ? new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'long', day: 'numeric' }) : '—');
  const $ = (sel, root = document) => root.querySelector(sel);
  const msg = (code) => ERRORS[code] || ERRORS.server;
  const setTitle = (t) => { document.getElementById('pt-title').textContent = t; document.title = `Purse Maison · ${t}`; };
  const base = () => `${location.origin}${location.pathname.replace(/\/(consign|sign|track)?$/, '/').replace(/portal\.html$/, '')}portal.html`;

  async function call(action, payload = {}) {
    let r;
    try {
      r = await fetch(FN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: CFG.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${CFG.SUPABASE_PUBLISHABLE_KEY}` },
        body: JSON.stringify({ action, ...payload }),
      });
    } catch (_) {
      throw new Error('network');
    }
    let data = {};
    try { data = await r.json(); } catch (_) { /* empty */ }
    if (!r.ok || data.error) throw new Error(data.error || 'server');
    return data;
  }

  /** Shrinks photos to at most 2000 px (JPEG) so they upload fast and stay under the size limits. */
  async function shrink(file) {
    if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) && !/\.(heic|heif)$/i.test(file.name)) return file;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
      return blob ? new File([blob], 'photo.jpg', { type: 'image/jpeg' }) : file;
    } catch (_) {
      return file;
    }
  }
  const extOf = (file) => ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[file.type] || '');

  async function upload(target, blob, name) {
    const fd = new FormData();
    fd.append('cacheControl', '3600');
    fd.append('', blob, name);
    const r = await fetch(target.url, { method: 'PUT', body: fd, headers: { 'x-upsert': 'false' } });
    if (!r.ok) throw new Error('file_missing');
  }

  function fieldError(form, name, text) {
    const el = form.querySelector(`[name="${name}"]`) || form.querySelector(`[data-for="${name}"]`);
    if (!el) return;
    el.classList.add('is-invalid');
    const box = el.closest('.pt-field') || el.parentElement;
    const e = document.createElement('div');
    e.className = 'pt-error';
    e.textContent = text;
    box.appendChild(e);
  }
  function clearErrors(form) {
    form.querySelectorAll('.pt-error').forEach((e) => e.remove());
    form.querySelectorAll('.is-invalid').forEach((e) => e.classList.remove('is-invalid'));
  }
  function showErrors(form, list) {
    clearErrors(form);
    list.forEach(([name, text]) => fieldError(form, name, text));
    const first = form.querySelector('.is-invalid');
    if (first) { first.scrollIntoView({ block: 'center', behavior: 'smooth' }); first.focus({ preventScroll: true }); }
    return list.length > 0;
  }
  function busy(btn, on, label) {
    if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="pt-spin"></span> ${esc(label || 'Please wait…')}`; }
    else { btn.disabled = false; btn.innerHTML = btn.dataset.label || btn.innerHTML; }
  }
  const phoneOk = (v) => /^(09|\+639)\d{9}$/.test(String(v).replace(/[\s-]/g, ''));
  const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(v) && v.length <= 120;

  // Cloudflare Turnstile (bot check). Skipped when no site key is configured.
  const Turnstile = {
    token: '',
    widget: null,
    async mount(el) {
      if (!CFG.TURNSTILE_SITE_KEY || !el) return;
      if (!window.turnstile) {
        await new Promise((res) => {
          const s = document.createElement('script');
          s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
          s.async = true; s.onload = res; s.onerror = res;
          document.head.appendChild(s);
        });
      }
      if (!window.turnstile) return;
      this.widget = window.turnstile.render(el, {
        sitekey: CFG.TURNSTILE_SITE_KEY,
        callback: (t) => { this.token = t; },
        'expired-callback': () => { this.token = ''; },
      });
    },
    reset() { if (this.widget !== null && window.turnstile) window.turnstile.reset(this.widget); this.token = ''; },
  };

  const payoutFields = (prefix = '') => `
    <div class="pt-row">
      <div class="pt-field"><label>Payout method</label>
        <select class="pt-input" name="payout_method"><option value="">${prefix || 'Choose…'}</option>${PAYOUTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
      <div class="pt-field" data-bank-only><label>Bank name</label><input class="pt-input" name="bank_name" placeholder="e.g. BDO, BPI, Metrobank" maxlength="80"></div>
    </div>
    <div class="pt-row">
      <div class="pt-field"><label>Account name</label><input class="pt-input" name="account_name" maxlength="120" autocomplete="off" placeholder="e.g. Maria Santos"></div>
      <div class="pt-field"><label>Account / mobile number</label><input class="pt-input" name="account_number" inputmode="numeric" maxlength="30" autocomplete="off" placeholder="e.g. 0917 123 4567"></div>
    </div>`;
  function bindPayout(form) {
    const sel = form.querySelector('[name="payout_method"]');
    const sync = () => form.querySelectorAll('[data-bank-only]').forEach((el) => { el.style.visibility = sel.value === 'bank' ? 'visible' : 'hidden'; });
    sel.addEventListener('change', sync);
    sync();
  }
  function payoutErrors(v, required) {
    const errs = [];
    if (!v.payout_method) { if (required) errs.push(['payout_method', 'Choose how you want to receive your payout.']); return errs; }
    if (v.payout_method === 'bank' && (v.bank_name || '').length < 2) errs.push(['bank_name', 'Enter the bank name.']);
    if (!NAME_RE.test(v.account_name || '')) errs.push(['account_name', 'Enter the account name (letters only).']);
    if (!/^\d{6,20}$/.test((v.account_number || '').replace(/[\s-]/g, ''))) errs.push(['account_number', 'Enter a valid account or mobile number (6 to 20 digits).']);
    return errs;
  }

  // ================================================================== Consign With Us
  function renderConsign() {
    setTitle('Consign With Us');
    const photos = [];
    app.innerHTML = `
      <form class="pt-card" id="consign-form" novalidate>
        <h2>Consign your luxury item</h2>
        <p class="pt-lead">Tell us about your item. Our team reviews every inquiry and will contact you within 1–2 days. You'll get a reference number right away.</p>

        <h3>Your details</h3>
        <div class="pt-field"><label>Full name *</label><input class="pt-input" name="name" autocomplete="name" maxlength="100" placeholder="e.g. Maria Santos"></div>
        <div class="pt-row">
          <div class="pt-field"><label>Mobile number *</label><input class="pt-input" name="phone" inputmode="tel" autocomplete="tel" placeholder="e.g. 0917 123 4567"></div>
          <div class="pt-field"><label>Email *</label><input class="pt-input" name="email" type="email" autocomplete="email" placeholder="e.g. mariasantos@gmail.com"><small>Updates on your item are sent here.</small></div>
        </div>
        <div class="pt-row">
          <div class="pt-field"><label>Social media</label><select class="pt-input" name="social_platform"><option value="">Choose…</option><option value="instagram">Instagram</option><option value="facebook">Facebook</option><option value="tiktok">TikTok</option></select></div>
          <div class="pt-field"><label>Username</label><input class="pt-input" name="social_handle" placeholder="e.g. @mariasantos" maxlength="100"></div>
        </div>
        <div class="pt-field"><label>Where did you hear about us?</label><select class="pt-input" name="source"><option value="">Choose…</option>${SOURCES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>

        <h3>Your item</h3>
        <div class="pt-row">
          <div class="pt-field"><label>Brand *</label><input class="pt-input" name="brand" placeholder="e.g. Chanel" maxlength="60"></div>
          <div class="pt-field"><label>Category</label><select class="pt-input" name="category"><option value="">Choose…</option>${CATEGORIES.map((c) => `<option>${c}</option>`).join('')}<option value="__other">Other (type it)</option></select><input class="pt-input pt-hidden" name="category_other" maxlength="40" placeholder="e.g. Vanity Case" autocomplete="off" style="margin-top:8px;"></div>
        </div>
        <div class="pt-field"><label>Item name / model *</label><input class="pt-input" name="model" placeholder="e.g. Boy Bag Small" maxlength="120"></div>
        <div class="pt-row">
          <div class="pt-field"><label>Color</label><input class="pt-input" name="color" placeholder="e.g. Black" maxlength="60"></div>
          <div class="pt-field"><label>Condition *</label><select class="pt-input" name="condition"><option value="">Choose…</option>${CONDITIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
        </div>
        <div class="pt-field"><span class="pt-label">Inclusions</span>
          <div class="pt-checks">${INCLUSIONS.map((i) => `<label class="pt-check"><input type="checkbox" name="inc" value="${i}"> ${i}</label>`).join('')}</div>
        </div>
        <div class="pt-row">
          <div class="pt-field"><label>Asking price (₱) *</label><input class="pt-input" name="asking_price" inputmode="numeric" placeholder="e.g. 150,000"></div>
          <div class="pt-field"><label>Notes</label><input class="pt-input" name="notes" placeholder="e.g. Caviar leather, light corner wear" maxlength="1000"></div>
        </div>

        <h3>Photos *</h3>
        <div class="pt-field" data-for="photos">
          <div class="pt-drop" id="drop" tabindex="0" role="button" aria-label="Upload photos">
            <span class="pt-upload-btn"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="M7 8l5-5 5 5"/><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>Upload</span>
            <div class="pt-drop-text">Choose photos or drag &amp; drop them here.</div>
            <small>JPG, PNG and WEBP. Max 10 MB each.</small>
          </div>
          <input type="file" id="photo-input" accept="image/*" multiple hidden>
          <div class="pt-thumbs" id="thumbs"></div>
        </div>


        <h3>Privacy</h3>
        <label class="pt-check" data-for="consent"><input type="checkbox" name="consent"> I agree to Purse Maison collecting and using my information and photos to review and process this consignment, as described in the Data Privacy Act of 2012.</label>
        <div id="turnstile" style="margin:14px 0;"></div>
        <div id="consign-alert"></div>
        <button class="pt-btn" type="submit">Submit Inquiry</button>
      </form>`;

    const form = $('#consign-form');
    const input = $('#photo-input');
    const drop = $('#drop');
    Turnstile.mount($('#turnstile'));

    const catSel = form.querySelector('[name="category"]');
    const catOther = form.querySelector('[name="category_other"]');
    catSel.addEventListener('change', () => {
      catOther.classList.toggle('pt-hidden', catSel.value !== '__other');
      if (catSel.value === '__other') catOther.focus(); else catOther.value = '';
    });

    const amount = form.querySelector('[name="asking_price"]');
    amount.addEventListener('input', () => {
      const d = amount.value.replace(/\D/g, '').replace(/^0+/, '');
      amount.value = d ? Number(d).toLocaleString('en-PH') : '';
    });

    const draw = () => {
      $('#thumbs').innerHTML = photos.map((p, i) => `<div class="pt-thumb"><img src="${p.url}" alt="Photo ${i + 1}"><button type="button" data-rm="${i}" aria-label="Remove photo">×</button></div>`).join('');
      $('#thumbs').querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => {
        const [p] = photos.splice(Number(b.dataset.rm), 1);
        URL.revokeObjectURL(p.url);
        draw();
      }));
    };
    const add = async (files) => {
      for (const f of [...files]) {
        if (photos.length >= 10) break;
        if (!f.type.startsWith('image/')) continue;
        const small = await shrink(f);
        if (small.size > 10 * 1024 * 1024) continue;
        photos.push({ file: small, url: URL.createObjectURL(small) });
      }
      draw();
    };
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    input.addEventListener('change', () => { add(input.files); input.value = ''; });
    ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
    ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
    drop.addEventListener('drop', (e) => add(e.dataTransfer.files));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const v = Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'inc').map(([k, val]) => [k, String(val).trim()]));
      const errs = [];
      if (!NAME_RE.test(v.name)) errs.push(['name', 'Enter your full name (letters only).']);
      if (!phoneOk(v.phone)) errs.push(['phone', 'Enter a PH mobile number, e.g. 0917 123 4567.']);
      if (!emailOk(v.email)) errs.push(['email', 'Enter a valid email address.']);
      if (!ITEM_RE.test(v.brand)) errs.push(['brand', 'Enter the brand.']);
      if (!ITEM_RE.test(v.model)) errs.push(['model', 'Enter the item name or model.']);
      if (v.color && !ITEM_RE.test(v.color)) errs.push(['color', 'Use letters and numbers only.']);
      if (v.category === '__other') v.category = v.category_other || '';
      delete v.category_other;
      if (fd.get('category') === '__other' && (!ITEM_RE.test(v.category) || v.category.length < 2)) errs.push(['category_other', 'Type the category, e.g. Vanity Case.']);
      if (!v.condition) errs.push(['condition', 'Choose the condition.']);
      const ask = Number((v.asking_price || '').replace(/\D/g, ''));
      if (!ask || ask > 50000000) errs.push(['asking_price', 'Enter your asking price in pesos.']);
      if (photos.length < 3) errs.push(['photos', 'Add at least 3 photos.']);
      if (!fd.get('consent')) errs.push(['consent', 'Please tick the box to continue.']);
      if (showErrors(form, errs)) return;

      const btn = form.querySelector('[type="submit"]');
      busy(btn, true, 'Sending your inquiry…');
      $('#consign-alert').innerHTML = '';
      try {
        const data = { ...v, consent: true, inclusions: fd.getAll('inc').join(', '), asking_price: String(ask) };
        const out = await call('inquiry', { turnstile: Turnstile.token, data, photos: photos.map((p) => extOf(p.file) || 'jpg') });
        let failed = 0;
        for (let n = 0; n < out.uploads.length; n++) {
          busy(btn, true, `Uploading photo ${n + 1} of ${out.uploads.length}…`);
          try {
            await upload(out.uploads[n], photos[n].file, `photo-${n + 1}.${extOf(photos[n].file) || 'jpg'}`);
            await call('inquiry_photo', { item_id: out.item_id, path: out.uploads[n].path });
          } catch (_) { failed += 1; }
        }
        renderConsignDone(out, v.email, failed);
      } catch (err) {
        Turnstile.reset();
        busy(btn, false);
        $('#consign-alert').innerHTML = `<div class="pt-bad" style="margin-bottom:12px;">${esc(msg(err.message))}</div>`;
      }
    });
  }

  function linkBox(url) {
    return `<div class="pt-copy"><input class="pt-input" readonly value="${esc(url)}" aria-label="Your link"><button type="button" class="pt-btn small" data-copy="${esc(url)}">Copy</button></div>`;
  }
  function bindCopy(root) {
    root.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; }
      catch (_) { b.previousElementSibling.select(); }
    }));
  }

  function renderConsignDone(out, email, failed) {
    window.scrollTo(0, 0);
    const track = out.track_token ? `${base()}#track=${out.track_token}` : '';
    app.innerHTML = `
      <div class="pt-card">
        <div class="pt-ok" style="margin-bottom:14px;">✓ Thank you! We received your inquiry.</div>
        <div class="pt-label">Your reference number</div>
        <div class="pt-ref">${esc(out.reference)}</div>
        <p class="pt-lead">Please mention this number when you message us. Our team will review your item and contact you within 1–2 days.</p>
        ${failed ? `<div class="pt-warn" style="margin:12px 0;">${failed} photo${failed === 1 ? '' : 's'} did not upload. Our team may ask you to send ${failed === 1 ? 'it' : 'them'} again.</div>` : ''}
        <h3 style="font-size:12px; color:var(--blue); text-transform:uppercase; letter-spacing:.06em; margin:18px 0 6px;">Track your item</h3>
        ${track ? `<p class="pt-lead">Save this private link to check your item's status anytime. You'll need the last 4 digits of your mobile number to open it.</p>${linkBox(track)}`
          : `<p class="pt-lead">You already consign with us, so we've emailed your private tracking link to <strong>${esc(email)}</strong>.</p>`}
        <a class="pt-btn secondary" style="margin-top:16px;" href="${esc(base())}">Consign another item</a>
      </div>`;
    bindCopy(app);
  }

  // ================================================================== Phone check (agreement and tracking links)
  function renderPin(title, lead, onOk) {
    app.innerHTML = `
      <form class="pt-card" id="pin-form" novalidate style="text-align:center;">
        <h2>${esc(title)}</h2>
        <p class="pt-lead">${esc(lead)}</p>
        <p style="font-weight:600; margin:16px 0 0;">For your security, enter the last 4 digits of the mobile number you gave Purse Maison.</p>
        <div class="pt-pin">${[0, 1, 2, 3].map((n) => `<input inputmode="numeric" maxlength="1" autocomplete="off" aria-label="Digit ${n + 1}" data-pin="${n}">`).join('')}</div>
        <div id="pin-alert"></div>
        <button class="pt-btn" type="submit">Continue</button>
      </form>`;
    const boxes = [...app.querySelectorAll('[data-pin]')];
    boxes[0].focus();
    boxes.forEach((b, i) => {
      b.addEventListener('input', () => {
        b.value = b.value.replace(/\D/g, '').slice(-1);
        if (b.value && i < 3) boxes[i + 1].focus();
      });
      b.addEventListener('keydown', (e) => { if (e.key === 'Backspace' && !b.value && i > 0) boxes[i - 1].focus(); });
      b.addEventListener('paste', (e) => {
        const d = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 4);
        if (d.length === 4) { e.preventDefault(); d.split('').forEach((c, k) => { boxes[k].value = c; }); boxes[3].focus(); }
      });
    });
    $('#pin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = boxes.map((b) => b.value).join('');
      if (!/^\d{4}$/.test(pin)) { $('#pin-alert').innerHTML = '<div class="pt-bad" style="margin-bottom:12px;">Enter all 4 digits.</div>'; return; }
      const btn = e.target.querySelector('[type="submit"]');
      busy(btn, true, 'Checking…');
      try {
        await onOk(pin);
      } catch (err) {
        busy(btn, false);
        const fatal = ['invalid_link', 'link_cancelled', 'already_signed', 'link_expired', 'link_locked'].includes(err.message);
        if (fatal) return renderMessage(err.message === 'already_signed' ? 'Already signed' : 'Link not available', msg(err.message), err.message === 'already_signed');
        $('#pin-alert').innerHTML = `<div class="pt-bad" style="margin-bottom:12px;">${esc(msg(err.message))}</div>`;
        boxes.forEach((b) => { b.value = ''; });
        boxes[0].focus();
      }
    });
  }

  function renderMessage(title, text, good) {
    app.innerHTML = `<div class="pt-card"><h2>${esc(title)}</h2><div class="${good ? 'pt-ok' : 'pt-bad'}" style="margin-top:10px;">${esc(text)}</div></div>`;
  }

  // ================================================================== Agreement
  function renderAgreementStart(token) {
    setTitle('Consignment Agreement');
    // Opened from the Track page: the phone digits were already entered there
    let saved = '';
    try { saved = sessionStorage.getItem(`pm-pin-${token}`) || ''; sessionStorage.removeItem(`pm-pin-${token}`); } catch (_) { /* storage blocked */ }
    const ask = () => renderPin('Consignment Agreement', 'Complete your item details and the consignment agreement.',
      async (pin) => {
        const view = await call('agreement_view', { token, phone4: pin });
        renderAgreement(token, pin, view);
      });
    if (!/^\d{4}$/.test(saved)) return ask();
    app.innerHTML = '<div class="pt-card"><p class="pt-lead">Opening your agreement…</p></div>';
    call('agreement_view', { token, phone4: saved }).then((view) => renderAgreement(token, saved, view)).catch(ask);
  }

  function renderAgreement(token, pin, v) {
    window.scrollTo(0, 0);
    const c = v.consignor;
    const it = v.item;
    const cond = (CONDITIONS.find(([k]) => k === it.condition) || [null, it.condition_notes || '—'])[1];
    const hasPayout = !!c.payout_method;
    const payLabel = hasPayout ? `${(PAYOUTS.find(([k]) => k === c.payout_method) || [, c.payout_method])[1]}${c.bank_name ? ` (${c.bank_name})` : ''} · ${c.account_name} · ending ${c.account_number_end}` : '';
    const today = date(new Date().toISOString());
    const socials = [['instagram', 'IG'], ['facebook', 'FB'], ['tiktok', 'TikTok']];
    app.innerHTML = `
      <form class="pt-card pt-doc" id="sign-form" novalidate>
        <div class="pt-doc-head">
          <div class="pt-doc-logo"><img src="assets/images/LOGO_PURSE_MAISON-removebg-preview.png" alt="Purse Maison"></div>
          <div class="pt-doc-company">
            <div class="pt-doc-name">PURSE MAISON CORPORATION</div>
            <div>Unit 1601 &amp; 1619 One Park Drive Bldg., 9<sup>th</sup> Ave., cor 11<sup>th</sup> Drive, BGC, Taguig City NCR 1635, Philippines</div>
          </div>
        </div>
        <div class="pt-doc-title">
          <span>CONSIGNMENT AGREEMENT</span>
          <span class="pt-doc-no">PMC-CONS-${new Date().getFullYear()}-_____ <small>(numbered when signed)</small></span>
        </div>

        <p class="pt-doc-p">This agreement is made between Purse Maison Corporation (Consignee) represented by its President,
          <strong>${esc(v.president)}</strong>, and <strong>${esc(c.name)}</strong> (Consignor) with office/resident address at
          <textarea class="pt-blank pt-blank-wide" name="address" rows="1" maxlength="300" placeholder="e.g. Unit 12B, One Park Drive, BGC, Taguig City">${esc(c.address || '')}</textarea>
          contact number <span class="pt-blank pt-blank-fixed">${esc(c.phone)}</span>
          and social media user name (please specify if IG or FB):
          <select class="pt-blank pt-blank-select" name="social_platform"><option value="">Choose…</option>${socials.map(([k, l]) => `<option value="${k}" ${c.social_platform === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <input class="pt-blank" name="social_handle" value="${esc(c.social_handle || '')}" maxlength="100" placeholder="e.g. @mariasantos">.</p>

        <p class="pt-doc-p pt-doc-indent">WHEREAS, the Consignor own certain products, described in SECTION 1 below</p>
        <p class="pt-doc-p pt-doc-indent">WHEREAS, the Consignor wishes to sell the products on a given period which is 60 days.</p>
        <p class="pt-doc-p">NOW, THEREFORE, in consideration of the mutual premises and covenant contained in this Agreement, the Parties hereby agree as follows:</p>
        <ol class="pt-doc-terms">${(v.terms || []).map((t, n) => `<li><span>(${n + 1})</span><span>${esc(t)}</span></li>`).join('')}</ol>

        <table class="pt-doc-table">
          <thead><tr><th>ITEM NAME</th><th>CONDITION</th><th>INCLUSION</th><th>PRICE</th></tr></thead>
          <tbody><tr><td><strong>${esc(it.name)}</strong></td><td>${esc(cond)}</td><td>${esc(it.inclusions || '—')}</td><td class="pt-doc-price">${esc(Number(it.price || 0).toLocaleString('en-PH'))}</td></tr></tbody>
        </table>
        <p class="pt-lead" style="font-size:12px; margin-top:6px;">If anything in the item details is wrong, don't sign yet. Message Purse Maison first.</p>

        <div class="pt-doc-box">
          <h3>Payout account *</h3>
          ${hasPayout ? `<div class="pt-note" style="margin-bottom:10px;">On file: <strong>${esc(payLabel)}</strong>
            <label class="pt-check" style="margin-top:8px;"><input type="checkbox" id="change-payout"> Change payout details</label></div>` : ''}
          <div id="payout-box" class="${hasPayout ? 'pt-hidden' : ''}">${payoutFields('Choose…')}</div>
          <h3>Valid ID *</h3>
          ${c.id_on_file ? '<div class="pt-note">Your ID is already on file. Please bring the original when you drop off the item.</div>' : `
          <div class="pt-row">
            <div class="pt-field"><label>ID type</label><select class="pt-input" name="id_type"><option value="">Choose…</option>${Object.entries(v.id_types).sort((a, b) => a[1].localeCompare(b[1])).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></div>
            <div class="pt-field"><label>Photo of your ID</label><input class="pt-input" type="file" name="id_file" accept="image/*,application/pdf"><small>Bring the original ID when you drop off the item.</small></div>
          </div>`}
        </div>

        <label class="pt-check pt-doc-declare" data-for="agree"><input type="checkbox" name="agree"> We hereby declare that we have read, understood, and voluntarily agree to all the terms and conditions set forth in this Consignment Agreement.</label>

        <div class="pt-doc-sign">
          <div class="pt-doc-sign-row">
            <span class="pt-doc-sign-label">Consignor (Name &amp; Signature):</span>
            <input class="pt-blank" name="signer_name" autocomplete="off" placeholder="Type your full name: ${esc(c.name)}">
            <span class="pt-doc-sign-label">Date: <strong>${esc(today)}</strong></span>
          </div>
          <div class="pt-doc-sign-row">
            <span class="pt-doc-sign-label">Purse Maison Corporation by:</span>
            <span class="pt-blank pt-blank-fixed"><u>${esc(v.president)}</u></span>
            <span class="pt-doc-sign-label">Date: ____________</span>
          </div>
        </div>
        <div class="pt-note" style="margin:14px 0;">Submitting this form confirms your details and that you agree to the terms. You will sign the printed agreement in person when you bring your item to Purse Maison.</div>
        <div id="sign-alert"></div>
        <button class="pt-btn" type="submit">Submit Agreement</button>
      </form>`;

    const form = $('#sign-form');
    if (!hasPayout) bindPayout(form);
    const change = $('#change-payout');
    if (change) {
      bindPayout(form);
      change.addEventListener('change', () => $('#payout-box').classList.toggle('pt-hidden', !change.checked));
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const val = (k) => String(fd.get(k) || '').trim();
      const updatePayout = !hasPayout || (change && change.checked);
      const data = {
        agree: !!fd.get('agree'), signer_name: val('signer_name'), address: val('address'),
        social_platform: val('social_platform'), social_handle: val('social_handle'), id_type: val('id_type'),
      };
      if (updatePayout) Object.assign(data, { payout_method: val('payout_method'), bank_name: val('bank_name'), account_name: val('account_name'), account_number: val('account_number') });
      const idFile = fd.get('id_file');
      const errs = [];
      if (data.address.length < 5) errs.push(['address', 'Enter your office or home address.']);
      if (updatePayout) errs.push(...payoutErrors(data, true));
      if (!c.id_on_file && !data.id_type) errs.push(['id_type', 'Choose the type of ID.']);
      if (!c.id_on_file && !(idFile && idFile.size)) errs.push(['id_file', 'Upload a photo of your valid ID.']);
      if (!data.agree) errs.push(['agree', 'Please tick the box to agree to the terms.']);
      const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (norm(data.signer_name) !== norm(c.name)) errs.push(['signer_name', `Type your full name exactly as shown: ${c.name}`]);
      if (showErrors(form, errs)) return;

      const btn = form.querySelector('[type="submit"]');
      busy(btn, true, 'Submitting…');
      $('#sign-alert').innerHTML = '';
      try {
        let idUpload = null;
        if (!c.id_on_file) {
          idUpload = idFile.type === 'application/pdf' ? idFile : await shrink(idFile);
          if (idUpload.size > 5 * 1024 * 1024) throw new Error('id_too_big');
        }
        const files = await call('agreement_files', { token, phone4: pin, id_ext: idUpload ? extOf(idUpload) : '' });
        if (idUpload) {
          busy(btn, true, 'Uploading your ID…');
          await upload(files.id, idUpload, `id.${extOf(idUpload)}`);
        }
        busy(btn, true, 'Submitting…');
        const out = await call('agreement_sign', { token, phone4: pin, data: { ...data, signature_path: '', id_path: files.id ? files.id.path : '' } });
        buildPrintCopy(v, data, out.agreement_no, payLabel);
        renderSigned(out);
      } catch (err) {
        busy(btn, false);
        const text = err.message === 'id_too_big' ? 'The ID file is too large (max 5 MB). Please upload a smaller photo.' : msg(err.message);
        $('#sign-alert').innerHTML = `<div class="pt-bad" style="margin-bottom:12px;">${esc(text)}</div>`;
      }
    });
  }

  function buildPrintCopy(v, data, agreementNo, payLabel) {
    const c = v.consignor;
    const it = v.item;
    const box = document.getElementById('pt-print') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'pt-print' }));
    const cond = (CONDITIONS.find(([k]) => k === it.condition) || [null, it.condition_notes || '—'])[1];
    const social = [{ instagram: 'IG', facebook: 'FB', tiktok: 'TikTok' }[data.social_platform] || '', data.social_handle].filter(Boolean).join(' ') || '—';
    box.innerHTML = `
      <div class="pt-doc-head"><div class="pt-doc-logo"><img src="assets/images/LOGO_PURSE_MAISON-removebg-preview.png" alt=""></div>
        <div class="pt-doc-company"><div class="pt-doc-name">PURSE MAISON CORPORATION</div>Unit 1601 &amp; 1619 One Park Drive Bldg., 9th Ave., cor 11th Drive, BGC, Taguig City NCR 1635, Philippines</div></div>
      <div class="pt-doc-title"><span>CONSIGNMENT AGREEMENT</span><span class="pt-doc-no">${esc(agreementNo)}</span></div>
      <p>This agreement is made between Purse Maison Corporation (Consignee) represented by its President, ${esc(v.president)}, and <strong>${esc(c.name)}</strong> (Consignor)
        with office/resident address at <u>${esc(data.address)}</u>, contact number <u>${esc(c.phone)}</u> and social media user name (please specify if IG or FB): <u>${esc(social)}</u>.</p>
      <p>WHEREAS, the Consignor own certain products, described in SECTION 1 below</p>
      <p>WHEREAS, the Consignor wishes to sell the products on a given period which is 60 days.</p>
      <p>NOW, THEREFORE, in consideration of the mutual premises and covenant contained in this Agreement, the Parties hereby agree as follows:</p>
      <ol class="pt-doc-terms">${(v.terms || []).map((t, n) => `<li><span>(${n + 1})</span><span>${esc(t)}</span></li>`).join('')}</ol>
      <table class="pt-doc-table"><thead><tr><th>ITEM NAME</th><th>CONDITION</th><th>INCLUSION</th><th>PRICE</th></tr></thead>
        <tbody><tr><td>${esc(it.name)}</td><td>${esc(cond)}</td><td>${esc(it.inclusions || '—')}</td><td class="pt-doc-price">${esc(Number(it.price || 0).toLocaleString('en-PH'))}</td></tr></tbody></table>
      <p>We hereby declare that we have read, understood, and voluntarily agree to all the terms and conditions set forth in this Consignment Agreement.</p>
      <p class="pt-print-sign">Consignor (Name &amp; Signature): <span class="pt-print-signame">${esc(c.name)}</span> &nbsp;&nbsp; Date: <u>${esc(date(new Date().toISOString()))}</u></p>
      <p>Purse Maison Corporation by: <u>${esc(v.president)}</u> &nbsp; Date: ____________</p>
      <p style="font-size:10px;">Details submitted through the Purse Maison online form. To be signed in person.${payLabel ? ` Payout: ${esc(payLabel)}.` : ''}</p>
      <div class="pt-doc-notary">
        <p><strong>REPUBLIC OF THE PHILIPPINES)</strong><br>____________________________) S.S.</p>
        <p style="text-align:center;"><strong>ACKNOWLEDGMENT</strong></p>
        <p>BEFORE ME, a NOTARY PUBLIC for and in the above jurisdiction, on ____________, personally appeared the following parties:</p>
        <table style="width:100%;"><tr><td>Name<br><strong>${esc(v.president)}</strong><br><strong>${esc(c.name)}</strong></td><td>Gov't. Issued I.D.<br>____________<br>____________</td></tr></table>
        <p>presenting an integrally complete instrument entitled "CONSIGNMENT AGREEMENT" consisting four (1) page, including this page, and is attested to be identified by me through competent evidence of identity and they personally represent to me that the signatures on the instrument was voluntarily affixed by them for the purposes stated in the instrument as their free and voluntary act and deed.</p>
        <p>Witness my hand and seal this ______ day of ____________ ${new Date().getFullYear()}.</p>
        <p style="font-size:10px;">Doc. No.: ______;<br>Page No.: ______;<br>Book No.: ______;</p>
      </div>`;
  }

  function renderSigned(out) {
    window.scrollTo(0, 0);
    const track = `${base()}#track=${out.track_token}`;
    app.innerHTML = `
      <div class="pt-card">
        <div class="pt-ok" style="margin-bottom:14px;">✓ Agreement submitted. Thank you!</div>
        <div class="pt-label">Agreement number</div>
        <div class="pt-ref">${esc(out.agreement_no)}</div>
        <p class="pt-lead">For item ${esc(out.reference)}. Please bring the item and your original valid ID on your appointment.</p>
        <button type="button" class="pt-btn secondary" id="print-copy">Save a copy (PDF)</button>
        <h3 style="font-size:12px; color:var(--blue); text-transform:uppercase; letter-spacing:.06em; margin:20px 0 6px;">Track your items</h3>
        <p class="pt-lead">Save this private link to follow your item, book your drop-off, pick-up or courier appointment, see your payout and download the authentication certificate. You'll need the last 4 digits of your mobile number.</p>
        ${linkBox(track)}
      </div>`;
    bindCopy(app);
    $('#print-copy').addEventListener('click', () => window.print());
  }

  /** Simple signature pad: pointer events, white background, exports PNG. */
  function SignaturePad(canvas, onStart) {
    const ctx = canvas.getContext('2d');
    let drawing = false;
    let empty = true;
    let last = null;
    const size = () => {
      const r = canvas.getBoundingClientRect();
      const ratio = Math.max(window.devicePixelRatio || 1, 1);
      const old = empty ? null : canvas.toDataURL();
      canvas.width = r.width * ratio;
      canvas.height = r.height * ratio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, r.width, r.height);
      ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0B1252';
      if (old) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, r.width, r.height); img.src = old; }
    };
    size();
    window.addEventListener('resize', size);
    const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    canvas.addEventListener('pointerdown', (e) => { drawing = true; last = pos(e); canvas.setPointerCapture(e.pointerId); if (empty && onStart) onStart(); });
    canvas.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = pos(e);
      ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      last = p; empty = false;
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => canvas.addEventListener(ev, () => { drawing = false; }));
    return {
      isEmpty: () => empty,
      clear: () => { empty = true; size(); },
      toDataURL: () => canvas.toDataURL('image/png'),
      toBlob: () => new Promise((res) => canvas.toBlob(res, 'image/png')),
    };
  }

  // ================================================================== Track My Items
  function renderTrackRequest() {
    setTitle('Track My Items');
    app.innerHTML = `
      <form class="pt-card" id="req-form" novalidate>
        <h2>Track My Items</h2>
        <p class="pt-lead">Lost your tracking link? Enter the email you gave Purse Maison and we'll send it to you.</p>
        <div class="pt-field"><label>Email</label><input class="pt-input" name="email" type="email" autocomplete="email" placeholder="e.g. mariasantos@gmail.com"></div>
        <div id="turnstile" style="margin:12px 0;"></div>
        <div id="req-alert"></div>
        <button class="pt-btn" type="submit">Email Me My Link</button>
      </form>`;
    Turnstile.mount($('#turnstile'));
    $('#req-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const email = String(new FormData(form).get('email') || '').trim();
      if (showErrors(form, emailOk(email) ? [] : [['email', 'Enter a valid email address.']])) return;
      const btn = form.querySelector('[type="submit"]');
      busy(btn, true, 'Sending…');
      try {
        await call('track_email', { turnstile: Turnstile.token, email });
        renderMessage('Check your email', 'If this email is registered with Purse Maison, your tracking link is on its way. It may take up to an hour to arrive.', true);
      } catch (err) {
        Turnstile.reset();
        busy(btn, false);
        $('#req-alert').innerHTML = `<div class="pt-bad" style="margin-bottom:12px;">${esc(msg(err.message))}</div>`;
      }
    });
  }

  function renderTrackStart(token) {
    setTitle('Track My Items');
    renderPin('Track My Items', 'See where your consigned items are, your contract days, payouts and certificates.', async (pin) => {
      const view = await call('track_view', { token, phone4: pin });
      renderTrack(token, pin, view);
    });
  }

  function statusTone(i) {
    if (['sold'].includes(i.stage) || i.payout_status === 'released') return 'good';
    if (['closed_fake', 'closed_rejected', 'archived'].includes(i.stage)) return 'bad';
    if (i.stage === 'authentication_payment' && !i.proof_uploaded) return 'warn';
    return '';
  }

  function renderTrack(token, pin, v) {
    window.scrollTo(0, 0);
    const items = v.items || [];
    const payoutText = (i) => (i.payout_status === 'released' ? `Released ${date(i.payout_released_at)}`
      : i.payout_status ? `Due by ${date(i.payout_due_by)}` : '');
    app.innerHTML = `
      <div class="pt-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
          <div><h2>Hi, ${esc(v.name.split(' ')[0])}!</h2><p class="pt-lead">${items.length} item${items.length === 1 ? '' : 's'} with Purse Maison</p></div>
          <button type="button" class="pt-btn small secondary" id="refresh">Refresh</button>
        </div>
      </div>
      ${items.map((i) => `
        <div class="pt-item" data-ref="${esc(i.reference)}">
          <div class="pt-item-head">
            <div><strong>${esc(i.name)}</strong><div class="pt-lead" style="font-size:12px;">Ref ${esc(i.reference)}${i.agreement_no ? ` · Agreement ${esc(i.agreement_no)}` : ''}</div></div>
            <span class="pt-badge ${statusTone(i)}">${esc(i.stage === 'authentication_payment' && !i.proof_uploaded ? 'Authentication fee due' : i.status)}</span>
          </div>
          <div class="pt-facts">
            ${i.listed_on ? `<div><span>Listed on</span>${esc(date(i.listed_on))}</div>` : ''}
            ${i.days_left != null ? `<div><span>Contract</span>${i.days_left > 0 ? `${i.days_left} days left (ends ${esc(date(i.contract_end))})` : `Ended ${esc(date(i.contract_end))}`}</div>` : ''}
            ${i.expected_payout ? `<div><span>${i.payout_status ? 'Your payout' : 'Agreed payout'}</span>${peso(i.expected_payout)}</div>` : ''}
            ${payoutText(i) ? `<div><span>Payout status</span>${esc(payoutText(i))}</div>` : ''}
            ${i.pull_out_fee != null ? `<div><span>Pull-out fee</span>${peso(i.pull_out_fee)}</div>` : ''}
          </div>
          ${i.stage === 'authentication_payment' ? (i.proof_uploaded
            ? '<div class="pt-ok">Proof of payment received. We\'ll confirm it and start authenticating your item.</div>'
            : `<div class="pt-warn">
                <strong>Authentication fee: ${peso(i.auth_fee)}</strong> (non-refundable). Pay through QR PH (GCash, Maya or your bank app) using the QR code Purse Maison sent you, then upload your receipt here. Authentication starts once payment is confirmed.
                <form class="proof-form" data-ref="${esc(i.reference)}" style="margin-top:10px;" novalidate>
                  <div class="pt-row">
                    <div class="pt-field"><label>Receipt or screenshot *</label><input class="pt-input" type="file" name="proof" accept="image/*,application/pdf"></div>
                    <div class="pt-field"><label>Reference number</label><input class="pt-input" name="payment_ref" placeholder="e.g. QPH-992019203" maxlength="40"></div>
                  </div>
                  <button class="pt-btn small" type="submit">Upload Proof of Payment</button>
                </form>
              </div>`) : ''}
          ${i.can_sign ? `<div class="pt-warn" style="margin-top:12px;">
              <strong>Your item is approved!</strong> Next, fill out your Consignment Agreement. After that you can book your appointment here.
              <div style="margin-top:10px;"><button type="button" class="pt-btn small" data-agree="${esc(i.reference)}">Fill out Consignment Agreement</button></div>
            </div>` : ''}
          ${i.stage === 'appointment_scheduling' && i.agreement_no ? bookingBox(i) : ''}
          ${i.has_certificate ? `<button type="button" class="pt-btn small secondary" data-cert="${esc(i.reference)}" style="margin-top:10px;">⬇ Download Certificate of Authentication</button>` : ''}
          ${(i.timeline || []).length ? `<details style="margin-top:10px;"><summary style="cursor:pointer; font-size:13px; font-weight:600;">Timeline</summary>
            <ul class="pt-timeline">${i.timeline.map((t) => `<li>${esc(t.status)}<time>${esc(date(t.at))}</time></li>`).join('')}</ul></details>` : ''}
        </div>`).join('') || '<div class="pt-card"><p class="pt-lead">No items yet.</p></div>'}`;

    $('#refresh').addEventListener('click', async (e) => {
      busy(e.target, true, 'Refreshing…');
      try { renderTrack(token, pin, await call('track_view', { token, phone4: pin })); }
      catch (err) { busy(e.target, false); alert(msg(err.message)); }
    });
    app.querySelectorAll('[data-cert]').forEach((b) => b.addEventListener('click', async () => {
      const win = window.open('', '_blank');
      try {
        const out = await call('certificate', { token, phone4: pin, reference: b.dataset.cert });
        if (win) win.location = out.url; else location.href = out.url;
      } catch (err) { if (win) win.close(); alert(msg(err.message)); }
    }));
    app.querySelectorAll('.proof-form').forEach((form) => form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const file = form.querySelector('[name="proof"]').files[0];
      const ref = form.querySelector('[name="payment_ref"]').value.trim();
      const errs = [];
      if (!file) errs.push(['proof', 'Choose your receipt or screenshot.']);
      if (ref && !/^[A-Za-z0-9/-]{2,40}$/.test(ref)) errs.push(['payment_ref', ERRORS.bad_reference]);
      if (showErrors(form, errs)) return;
      const btn = form.querySelector('[type="submit"]');
      busy(btn, true, 'Uploading…');
      try {
        const f = file.type === 'application/pdf' ? file : await shrink(file);
        if (f.size > 5 * 1024 * 1024) throw new Error('bad_file');
        const up = await call('proof_upload', { token, phone4: pin, reference: form.dataset.ref, ext: extOf(f) || 'jpg' });
        await upload(up.upload, f, `proof.${extOf(f) || 'jpg'}`);
        await call('proof_submit', { token, phone4: pin, reference: form.dataset.ref, path: up.upload.path, payment_ref: ref });
        renderTrack(token, pin, await call('track_view', { token, phone4: pin }));
      } catch (err) {
        busy(btn, false);
        showErrors(form, [['proof', msg(err.message)]]);
      }
    }));
    app.querySelectorAll('[data-agree]').forEach((b) => b.addEventListener('click', async () => {
      busy(b, true, 'Opening…');
      try {
        const out = await call('agreement_open', { token, phone4: pin, reference: b.dataset.agree });
        try { sessionStorage.setItem(`pm-pin-${out.token}`, pin); } catch (_) { /* storage blocked: the page asks for the digits again */ }
        location.hash = `#sign=${out.token}`;
      } catch (err) { busy(b, false); alert(msg(err.message)); }
    }));
    bindBooking(token, pin);
  }

  /** Appointment & Fulfillment: the same method and date/time the staff set in Intake. */
  function bookingBox(i) {
    const booked = i.appointment_at
      ? `<div class="pt-ok" style="margin-bottom:10px;">Your appointment: <strong>${esc((METHODS.find(([k]) => k === i.fulfillment_method) || [, i.fulfillment_method || ''])[1])}</strong> · ${esc(dateTime(i.appointment_at))}</div>` : '';
    if (!i.can_book) {
      return `<div style="margin-top:12px;">${booked}<p class="pt-lead" style="font-size:12.5px;">To change your appointment, please message Purse Maison.</p></div>`;
    }
    const now = new Date();
    const min = manilaInput(new Date(now.getTime() + 24 * 3600000)).slice(0, 10) + 'T10:00';
    const max = manilaInput(new Date(now.getTime() + 14 * 24 * 3600000)).slice(0, 10) + 'T18:00';
    return `
      <div style="margin-top:14px;">
        <h3 style="margin:6px 0 10px;">Appointment &amp; Fulfillment</h3>
        ${booked}
        <form class="booking-form" data-ref="${esc(i.reference)}" novalidate>
          <div class="pt-row">
            <div class="pt-field"><label>Method</label><select class="pt-input" name="method"><option value="">Choose…</option>${METHODS.map(([k, l]) => `<option value="${k}" ${k === i.fulfillment_method ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
            <div class="pt-field"><label>Date and time</label><input class="pt-input" type="datetime-local" name="at" step="1800" min="${min}" max="${max}" value="${i.appointment_at ? manilaInput(new Date(i.appointment_at)) : ''}"></div>
          </div>
          <p class="pt-lead" style="font-size:12px; margin-top:-6px;">Showroom hours: Mon–Sat 10:00 AM–7:00 PM, Sun 1:00 PM–7:00 PM. Book from tomorrow up to 14 days ahead, on the hour or half hour.</p>
          <button class="pt-btn" type="submit">${i.appointment_at ? 'Change Appointment' : 'Save Appointment'}</button>
        </form>
      </div>`;
  }

  function bindBooking(token, pin) {
    app.querySelectorAll('.booking-form').forEach((form) => form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const method = form.querySelector('[name="method"]').value;
      const at = form.querySelector('[name="at"]').value;
      const errs = [];
      if (!method) errs.push(['method', ERRORS.bad_method]);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at)) errs.push(['at', 'Choose the date and time.']);
      if (showErrors(form, errs)) return;
      const btn = form.querySelector('[type="submit"]');
      busy(btn, true, 'Saving…');
      try {
        await call('booking_save', { token, phone4: pin, reference: form.dataset.ref, method, at: `${at}:00+08:00` });
        renderTrack(token, pin, await call('track_view', { token, phone4: pin }));
      } catch (err) {
        busy(btn, false);
        showErrors(form, [['at', msg(err.message)]]);
      }
    }));
  }

  // ================================================================== Router
  function route() {
    if (!CFG.SUPABASE_URL) { app.innerHTML = '<div class="pt-card pt-bad">This page is not set up yet.</div>'; return; }
    const hash = location.hash.replace(/^#\/?/, '');
    const [key, value] = hash.split('=');
    const token = /^[0-9a-f]{64}$/.test(value || '') ? value : '';
    if (key === 'sign') return token ? renderAgreementStart(token) : renderMessage('Link not available', ERRORS.invalid_link);
    if (key === 'track') return token ? renderTrackStart(token) : renderTrackRequest();
    if (/\/track\/?$/.test(location.pathname)) return renderTrackRequest();
    return renderConsign();
  }
  window.addEventListener('hashchange', () => { window.scrollTo(0, 0); route(); });
  route();
})();
