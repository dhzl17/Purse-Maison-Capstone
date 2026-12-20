// Edge Function: customer-portal
// The only door between the public customer pages (portal.html) and the database.
// Customers never get database access: this function checks every request, then calls the portal_* SQL functions
// (Module 32), which only the service role may run.
//
// Secrets (Supabase -> Edge Functions -> Secrets): TURNSTILE_SECRET_KEY (optional). SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
// Turn OFF "Verify JWT" (customers are not logged in; this function does its own checks).

import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const IMAGE_EXT: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const DOC_EXT: Record<string, string> = { ...IMAGE_EXT, pdf: 'application/pdf' };
const MAX_BODY = 64 * 1024; // JSON only; files go straight to storage with signed upload links

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
const fail = (code: string, status = 400) => json(status, { error: code });

function clientIp(req: Request) {
  return (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || req.headers.get('cf-connecting-ip') || 'unknown';
}

async function rpc(fn: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(fn, args);
  if (error) { console.error(fn, error.message); throw new Error('server'); }
  return data;
}

/** true when this request is within the limit (counts it). */
async function allowed(kind: string, key: string, limit: number, minutes: number) {
  return await rpc('portal_hit', { p_kind: kind, p_key: key, p_limit: limit, p_minutes: minutes }) === true;
}

async function turnstileOk(token: unknown, ip: string) {
  const secret = Deno.env.get('TURNSTILE_SECRET_KEY');
  if (!secret) { console.warn('TURNSTILE_SECRET_KEY is not set: bot check skipped'); return true; }
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  form.append('remoteip', ip);
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const out = await r.json();
    return out.success === true;
  } catch (_) {
    return false;
  }
}

const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const linkToken = (v: unknown) => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : '');
const phone4 = (v: unknown) => (typeof v === 'string' && /^\d{4}$/.test(v) ? v : '');
const rand = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);

async function signedUpload(bucket: string, path: string) {
  const { data, error } = await db.storage.from(bucket).createSignedUploadUrl(path);
  if (error || !data) { console.error('signed upload', bucket, error?.message); throw new Error('server'); }
  return { bucket, path, url: data.signedUrl };
}

/** Checks a link and the phone digits; returns ids or an error code. Counts wrong phone tries. */
async function checkLink(token: string, purpose: 'agreement' | 'track', p4: string) {
  const rows = await rpc('portal_check_link', { p_token: token, p_purpose: purpose, p_phone4: p4 });
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row || row.problem) return { problem: (row && row.problem) || 'invalid_link' } as const;
  return { consignorId: row.consignor_id as string, itemId: row.item_id as string | null } as const;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail('method', 405);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return fail('too_large', 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch (_) { return fail('bad_request'); }

  const ip = clientIp(req);
  const action = str(body.action, 40);

  try {
    // ---------------------------------------------------------------- Consign With Us
    if (action === 'inquiry') {
      if (!(await allowed('inquiry_ip', ip, 5, 60))) return fail('too_many', 429);
      if (!(await turnstileOk(body.turnstile, ip))) return fail('bot_check');
      const d = (body.data || {}) as Record<string, unknown>;
      const phone = str(d.phone, 20).replace(/[\s-]/g, '');
      if (!(await allowed('inquiry_phone', phone || ip, 3, 1440))) return fail('too_many', 429);
      const photos = Array.isArray(body.photos) ? body.photos.slice(0, 10).map((e) => str(e, 5).toLowerCase()) : [];
      if (photos.some((e) => !IMAGE_EXT[e])) return fail('bad_file');
      if (photos.length < 3) return fail('need_photos');

      const data = {
        consent: d.consent === true, name: str(d.name, 100), phone, email: str(d.email, 120),
        social_platform: str(d.social_platform, 20), social_handle: str(d.social_handle, 100),
        payout_method: str(d.payout_method, 10), bank_name: str(d.bank_name, 80), account_name: str(d.account_name, 120),
        account_number: str(d.account_number, 30), brand: str(d.brand, 60), model: str(d.model, 120), color: str(d.color, 60),
        category: str(d.category, 40), condition: str(d.condition, 20), inclusions: str(d.inclusions, 200),
        asking_price: str(d.asking_price, 12).replace(/[^\d]/g, ''), source: str(d.source, 20), notes: str(d.notes, 1000),
      };
      const out = await rpc('portal_submit_inquiry', { p: data });
      if (out.error) return fail(out.error);
      const uploads = [];
      for (let n = 0; n < photos.length; n++) {
        uploads.push(await signedUpload('intake-photos', `online/${out.item_id}/${n + 1}-${rand()}.${photos[n] === 'jpeg' ? 'jpg' : photos[n]}`));
      }
      return json(200, { reference: out.reference, track_token: out.track_token, returning: out.returning, item_id: out.item_id, uploads });
    }

    if (action === 'inquiry_photo') {
      if (!(await allowed('photo_ip', ip, 40, 60))) return fail('too_many', 429);
      const itemId = str(body.item_id, 40);
      if (!/^[0-9a-f-]{36}$/.test(itemId)) return fail('bad_request');
      const out = await rpc('portal_add_inquiry_photo', { p_item: itemId, p_path: str(body.path, 200) });
      return out.error ? fail(out.error) : json(200, { ok: true });
    }

    // ---------------------------------------------------------------- Agreement link
    if (action.startsWith('agreement_') && action !== 'agreement_open') {   // agreement_open comes from the Track page (below)
      const token = linkToken(body.token);
      const p4 = phone4(body.phone4);
      if (!token) return fail('invalid_link');
      if (!(await allowed('link_ip', ip, 60, 10))) return fail('too_many', 429);

      if (action === 'agreement_view') {
        const out = await rpc('portal_agreement_view', { p_token: token, p_phone4: p4 });
        return out.error ? fail(out.error) : json(200, out);
      }
      if (action === 'agreement_files') {
        const link = await checkLink(token, 'agreement', p4);
        if ('problem' in link) return fail(link.problem as string);
        const stamp = Date.now();
        const result: Record<string, unknown> = {
          signature: await signedUpload('signatures', `${link.consignorId}/${link.itemId}/signature-online-${stamp}-${rand()}.png`),
        };
        const idExt = str(body.id_ext, 5).toLowerCase();
        if (idExt) {
          if (!DOC_EXT[idExt]) return fail('bad_file');
          result.id = await signedUpload('consignor-ids', `${link.consignorId}/online-id-${stamp}-${rand()}.${idExt === 'jpeg' ? 'jpg' : idExt}`);
        }
        return json(200, result);
      }
      if (action === 'agreement_sign') {
        const d = (body.data || {}) as Record<string, unknown>;
        const data = {
          agree: d.agree === true, signer_name: str(d.signer_name, 100), address: str(d.address, 300),
          social_platform: str(d.social_platform, 20), social_handle: str(d.social_handle, 100),
          payout_method: str(d.payout_method, 10), bank_name: str(d.bank_name, 80), account_name: str(d.account_name, 120),
          account_number: str(d.account_number, 30), signature_path: str(d.signature_path, 300), id_path: str(d.id_path, 300),
          id_type: str(d.id_type, 30),
        };
        const out = await rpc('portal_sign_agreement', {
          p_token: token, p_phone4: p4, p: data, p_ip: ip, p_user_agent: str(req.headers.get('user-agent'), 400),
        });
        return out.error ? fail(out.error) : json(200, out);
      }
      return fail('bad_request');
    }

    // ---------------------------------------------------------------- Track My Items
    if (action === 'track_email') {
      if (!(await allowed('track_email_ip', ip, 5, 60))) return fail('too_many', 429);
      if (!(await turnstileOk(body.turnstile, ip))) return fail('bot_check');
      const email = str(body.email, 120).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return fail('bad_email');
      if (!(await allowed('track_email_addr', email, 3, 60))) return json(200, { ok: true });
      await rpc('portal_request_track_email', { p_email: email });
      return json(200, { ok: true }); // same answer whether or not the email is on file
    }

    if (['track_view', 'certificate', 'proof_upload', 'proof_submit', 'booking_save','agreement_open'].includes(action)) {
      const token = linkToken(body.token);
      const p4 = phone4(body.phone4);
      if (!token) return fail('invalid_link');
      if (!(await allowed('link_ip', ip, 60, 10))) return fail('too_many', 429);
      const reference = str(body.reference, 20);

      if (action === 'track_view') {
        const out = await rpc('portal_track_view', { p_token: token, p_phone4: p4 });
        return out.error ? fail(out.error) : json(200, out);
      }
      if (action === 'certificate') {
        const out = await rpc('portal_certificate_path', { p_token: token, p_phone4: p4, p_reference: reference });
        if (out.error) return fail(out.error);
        const { data, error } = await db.storage.from('certificates').createSignedUrl(out.path, 300, { download: true });
        if (error || !data) return fail('no_certificate');
        return json(200, { url: data.signedUrl });
      }
      if (action === 'proof_upload') {
        const link = await checkLink(token, 'track', p4);
        if ('problem' in link) return fail(link.problem as string);
        const ext = str(body.ext, 5).toLowerCase();
        if (!DOC_EXT[ext]) return fail('bad_file');
        const { data: item } = await db.from('consignment_items').select('id, current_stage')
          .eq('item_code', reference).eq('consignor_id', link.consignorId).maybeSingle();
        if (!item) return fail('item_not_found');
        if (item.current_stage !== 'authentication_payment') return fail('payment_not_requested');
        return json(200, { upload: await signedUpload('payment-proofs', `${item.id}/online-${Date.now()}-${rand()}.${ext === 'jpeg' ? 'jpg' : ext}`) });
      }
      if (action === 'agreement_open') {
        const out = await rpc('portal_agreement_from_track', { p_token: token, p_phone4: p4, p_reference: reference });
        return out.error ? fail(out.error) : json(200, out);
      }
            if (action === 'booking_save') {
        const at = str(body.at, 40);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?\+08:00$/.test(at)) return fail('bad_date');
        const out = await rpc('portal_book_appointment', {
          p_token: token, p_phone4: p4, p_reference: reference, p_method: str(body.method, 20), p_at: at,
        });
        return out.error ? fail(out.error) : json(200, out);
      }
      if (action === 'proof_submit') {
        const out = await rpc('portal_add_payment_proof', {
          p_token: token, p_phone4: p4, p_reference: reference, p_path: str(body.path, 300), p_payment_ref: str(body.payment_ref, 40),
        });
        return out.error ? fail(out.error) : json(200, { ok: true });
      }
    }

    return fail('bad_request');
  } catch (err) {
    console.error('customer-portal', action, err);
    return fail('server', 500);
  }
});