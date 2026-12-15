"""
Purse Maison email sender.

Sends the consignor emails waiting in the notifications outbox, and the
"here is your Track My Items link" emails waiting in portal_emails.

  python send_notifications.py            send waiting emails
  python send_notifications.py --dry-run  show what would be sent; changes nothing
"""

import os
import smtplib
import sys
from datetime import date, datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr, make_msgid

import requests
from dotenv import load_dotenv

load_dotenv()  # reads .env on your computer; GitHub passes these values in directly
API = os.environ["SUPABASE_URL"].rstrip("/").removesuffix("/rest/v1") + "/rest/v1"
KEY = os.environ["SUPABASE_SECRET_KEY"]

STORE = "Purse Maison"
MAX_ATTEMPTS = 5   # after this many failed tries, an email is marked 'failed'
BATCH = 50         # most emails sent in one run


# ---------- Talking to Supabase ----------

def api(method, path, params=None, body=None):
    headers = {"apikey": KEY, "Content-Type": "application/json"}
    response = requests.request(method, f"{API}/{path}", headers=headers,
                                params=params, json=body, timeout=60)
    if not response.ok:
        raise RuntimeError(f"{method} {path} failed ({response.status_code}): {response.text}")
    return response.json() if response.text else None


def load_portal_url():
    rows = api("GET", "app_settings", {"select": "value", "key": "eq.portal_url"})
    return (rows[0]["value"].strip() if rows else "")


def track_url(portal_url, consignor_id, cache):
    """The consignor's private Track My Items link (made if they don't have one yet)."""
    if not portal_url or not consignor_id:
        return ""
    if consignor_id not in cache:
        token = api("POST", "rpc/ensure_track_link", body={"p_consignor": consignor_id})
        cache[consignor_id] = f"{portal_url.rstrip('/')}/track#track={token}" if token else ""
    return cache[consignor_id]


def load_pending_links():
    return api("GET", "portal_emails", {
        "select": "id,kind,attempts,consignor_id,consignors(full_name,email)",
        "status": "eq.pending",
        "order": "created_at",
        "limit": str(BATCH)})


def mark_link_email(email_id, changes):
    api("PATCH", "portal_emails", {"id": f"eq.{email_id}"}, changes)


def load_pending():
    return api("GET", "notifications", {
        "select": "id,notification_type,details,attempts,consignor_id,"
                  "consignors(full_name,email),consignment_items(item_code,brand,model,color)",
        "status": "eq.pending",
        "order": "created_at",
        "limit": str(BATCH)})


def mark(notification_id, changes):
    api("PATCH", "notifications", {"id": f"eq.{notification_id}"}, changes)


# ---------- Writing the emails ----------

def peso(value):
    return "₱{:,.2f}".format(float(value))


def nice_date(value):
    d = date.fromisoformat(str(value)[:10])
    return f"{d:%B} {d.day}, {d.year}"


def compose_link_email(e, link):
    first_name = ((e.get("consignors") or {}).get("full_name") or "").split(" ")[0] or "there"
    subject = "Your Purse Maison tracking link"
    lines = ["Here is your private Track My Items link. Open it to check your items, fill out your "
             "consignment agreement, book your appointment and see your payouts:",
             link,
             "You'll need the last 4 digits of the mobile number you gave us. "
             "Please don't share this link with anyone."]
    body = f"Hi {first_name},\n\n" + "\n\n".join(lines) + f"\n\nThank you,\n{STORE}\n"
    return subject, body


def compose(n, portal_url, link=""):
    item = n.get("consignment_items") or {}
    consignor = n.get("consignors") or {}
    d = n.get("details") or {}

    name = " ".join(p for p in (item.get("brand"), item.get("model"), item.get("color")) if p) or "item"
    ref = f"{name} ({item['item_code']})" if item.get("item_code") else name
    first_name = (consignor.get("full_name") or "").split(" ")[0] or "there"
    kind = n["notification_type"]

    if kind == "inquiry_received":
        subject = f"We received your consignment inquiry for {name}"
        lines = [f"Thank you! We received your inquiry for your {ref}. "
                 "Our team will review it and contact you within 1–2 days."]
    elif kind == "item_approved":
        subject = f"Your {name} is approved for consignment"
        lines = [f"Good news: your {ref} has been approved for consignment.",
                 "Next, open your Track My Items page to fill out your Consignment Agreement, "
                 "then book your drop-off, walk-in, pick-up or courier appointment."]
    elif kind == "agreement_signed":
        subject = f"We received your consignment agreement for {name}"
        number = f" ({d['agreement_no']})" if d.get("agreement_no") else ""
        lines = [f"We received your Consignment Agreement{number} for your {ref}.",
                 "If you haven't yet, please book your appointment on your Track My Items page. "
                 "Bring the item and your original valid ID. You'll sign the printed agreement in person."]
    elif kind == "authentication_fee_due":
        subject = f"Authentication fee for your {name}"
        fee = f" of {peso(d['fee'])}" if d.get("fee") is not None else ""
        lines = [f"Your {ref} is ready for authentication. The non-refundable authentication fee{fee} is now due.",
                 "Pay through QR PH (GCash, Maya or your bank app) using the QR code we sent you, "
                 "then upload your receipt on your Track My Items page."]
    elif kind == "item_authenticated":
        subject = f"Your {name} passed authentication"
        lines = [f"Your {ref} passed authentication. Next is photography and listing, "
                 "and we'll update you along the way."]
    elif kind == "item_received":
        subject = f"We've received your {name}"
        lines = [f"Your {ref} has arrived at our store. Next it goes through authentication, "
                 "photography and listing, and we'll update you along the way."]
    elif kind == "authentication_failed":
        subject = f"An update on your {name}"
        lines = [f"Unfortunately, your {ref} did not pass our authentication process, "
                 "so we can't list it for sale.",
                 "Our team will contact you about the next steps."]
    elif kind == "item_published":
        subject = f"Your {name} is now listed for sale"
        lines = [f"Your {ref} is now live and available to buyers."]
        if d.get("contract_end_date"):
            lines.append(f"Your consignment period runs until {nice_date(d['contract_end_date'])}.")
    elif kind == "item_sold":
        subject = f"Your {name} has sold"
        lines = [f"Good news: your {ref} has sold, and the buyer's payment has been verified."]
        if d.get("payout") is not None:
            due = f" by {nice_date(d['payout_due_by'])}" if d.get("payout_due_by") else ""
            lines.append(f"Your payout of {peso(d['payout'])} will be released{due}.")
    elif kind == "payout_released":
        subject = f"Your payout for {name} has been released"
        amount = f" of {peso(d['payout'])}" if d.get("payout") is not None else ""
        lines = [f"Your payout{amount} for your {ref} has been released."]
    elif kind == "contract_ending":
        subject = f"Your consignment period for {name} ends soon"
        when = f" on {nice_date(d['contract_end_date'])}" if d.get("contract_end_date") else " soon"
        lines = [f"The consignment period for your {ref} ends{when}.",
                 "If you'd like to extend it, please contact us before then."]
    elif kind == "item_withdrawn":
        subject = f"Your {name} has been released to you"
        lines = [f"Your {ref} has been withdrawn from consignment and released to you."]
        if d.get("pull_out_fee") and float(d["pull_out_fee"]) > 0:
            lines.append(f"A pull-out fee of {peso(d['pull_out_fee'])} was paid.")
    else:
        raise ValueError(f"Unknown notification type: {kind}")

    if link:
        lines.append("Check your items anytime with your private link "
                     f"(you'll need the last 4 digits of your mobile number):\n{link}")
    elif portal_url:
        lines.append(f"You can check all your items anytime at {portal_url}")

    body = f"Hi {first_name},\n\n" + "\n\n".join(lines) + f"\n\nThank you,\n{STORE}\n"
    return subject, body


# ---------- Sending ----------

def connect():
    host = os.environ.get("SMTP_HOST", "smtp.gmail.com")
    port = int(os.environ.get("SMTP_PORT", "587"))
    user = os.environ["SMTP_USER"]
    password = os.environ["SMTP_PASSWORD"]

    smtp = smtplib.SMTP_SSL(host, port, timeout=30) if port == 465 else smtplib.SMTP(host, port, timeout=30)
    if port != 465:
        smtp.starttls()
    smtp.login(user, password)
    return smtp, user


def send(smtp, sender, email, subject, body):
    message = EmailMessage()
    message["From"] = formataddr((STORE, sender))
    message["To"] = email
    message["Subject"] = subject
    message["Message-ID"] = make_msgid(domain=sender.split("@")[-1])
    message.set_content(body)
    smtp.send_message(message)


def main():
    dry_run = "--dry-run" in sys.argv

    if not dry_run:
        queued = api("POST", "rpc/queue_contract_reminders", body={})
        if queued:
            print(f"Queued {queued} contract reminder(s)")

    pending = load_pending()
    link_emails = load_pending_links()
    if not pending and not link_emails:
        print("No emails waiting.")
        return

    portal_url = load_portal_url()
    links = {}

    def link_for(consignor_id):
        if dry_run:   # a dry run never creates links
            return f"{portal_url.rstrip('/')}/track#track=(private link)" if portal_url else ""
        return track_url(portal_url, consignor_id, links)

    if dry_run:
        for n in pending:
            email = (n.get("consignors") or {}).get("email") or "(no email on file: would be skipped)"
            subject, body = compose(n, portal_url, link_for(n.get("consignor_id")))
            print(f"\nTo: {email}\nSubject: {subject}\n\n{body}" + "-" * 50)
        for e in link_emails:
            email = (e.get("consignors") or {}).get("email") or "(no email on file: would be skipped)"
            subject, body = compose_link_email(e, link_for(e.get("consignor_id")) or "(set portal_url first)")
            print(f"\nTo: {email}\nSubject: {subject}\n\n{body}" + "-" * 50)
        print(f"Dry run: {len(pending) + len(link_emails)} email(s) would be processed. Nothing was changed.")
        return

    try:
        smtp, sender = connect()
    except smtplib.SMTPAuthenticationError:
        print("Email login failed. Check SMTP_USER and SMTP_PASSWORD (use a Gmail app password).")
        sys.exit(1)

    sent = skipped = failed = 0
    with smtp:
        for n in pending:
            email = ((n.get("consignors") or {}).get("email") or "").strip()
            if not email:
                mark(n["id"], {"status": "skipped", "last_error": "Consignor has no email on file"})
                skipped += 1
                continue

            attempts = n["attempts"] + 1
            try:
                subject, body = compose(n, portal_url, link_for(n.get("consignor_id")))
                send(smtp, sender, email, subject, body)
                mark(n["id"], {"status": "sent", "sent_at": datetime.now(timezone.utc).isoformat(),
                               "recipient_email": email, "attempts": attempts, "last_error": None})
                sent += 1
            except Exception as error:
                mark(n["id"], {"status": "failed" if attempts >= MAX_ATTEMPTS else "pending",
                               "attempts": attempts, "last_error": str(error)[:500]})
                failed += 1
                print(f"  Could not send {n['notification_type']} to {email}: {error}")

        # "Email me my link" requests and returning customers' tracking links
        for e in link_emails:
            email = ((e.get("consignors") or {}).get("email") or "").strip()
            if not email:
                mark_link_email(e["id"], {"status": "skipped", "last_error": "Consignor has no email on file"})
                skipped += 1
                continue
            attempts = e["attempts"] + 1
            try:
                link = link_for(e.get("consignor_id"))
                if not link:
                    raise RuntimeError("Set portal_url in app_settings first (e.g. https://purse-maison.vercel.app)")
                subject, body = compose_link_email(e, link)
                send(smtp, sender, email, subject, body)
                mark_link_email(e["id"], {"status": "sent", "sent_at": datetime.now(timezone.utc).isoformat(),
                                          "attempts": attempts, "last_error": None})
                sent += 1
            except Exception as error:
                mark_link_email(e["id"], {"status": "failed" if attempts >= MAX_ATTEMPTS else "pending",
                                          "attempts": attempts, "last_error": str(error)[:500]})
                failed += 1
                print(f"  Could not send the tracking link to {email}: {error}")

    print(f"Sent {sent}, skipped {skipped} (no email), failed {failed}")

if __name__ == "__main__":
    main()