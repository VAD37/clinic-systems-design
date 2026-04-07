# Zalo ZBS (Zalo Business Solutions) Template Message — API Reference

> Source: Official Zalo Developer docs at `developers.zalo.me/docs/zbs-template-message/`
> Captured: 2026-04-07. Verify against live docs if behaviour diverges.

---

## 1. Overview

ZBS Template Message is Zalo's system for businesses to send structured, pre-approved messages to Zalo users. Messages can be sent **by phone number (SĐT)** or **by Zalo user ID (UID)**.

### Two delivery paths

| Path | When to use | API base |
|---|---|---|
| **SĐT (phone)** | Patient has no OA connection; send by phone number | `business.openapi.zalo.me` |
| **UID** | Patient follows the OA; send by Zalo user_id | `openapi.zalo.me` (OA API v3) |

**Clinic context:** We use SĐT path as the primary ZBS delivery method (patients may not follow the OA). UID-based sending is used for `sendText()` when we have a linked `zalo_contact_id`.

---

## 2. Permissions (Quyền)

The OA must delegate permissions to the AppID. Key permission groups:

### API permissions

| Permission group | APIs unlocked |
|---|---|
| **Gửi tin qua SĐT** (Send via phone) | Send message, Send with hash phone, Dev mode send, RSA send, Journey send, Get delivery status, Get quota, Get quality |
| **Quản lý Message Template** (Manage templates) | Create template, Edit template, Upload image, List templates, Get template detail, Get sample data, Get customer ratings |
| **Gửi tin nhắn** (Send messages) | Send via UID |

### Webhook permissions

| Permission group | Events |
|---|---|
| **Quản lý gửi tin qua SĐT** | User received SĐT message, Quota changes |
| **Quản lý gửi tin qua UID** | User received/read message, User sends message, OA sends message |
| **Quản lý message template** | Rating response, Template status change, Template quality change, Journey expiry/billing |

---

## 3. Templates

### 3.1 What is a Template?

A Template is a pre-defined, Zalo-approved message structure. Composed of **components** (the visual frame) and **parameters** (dynamic data injected at send time).

### 3.2 Template Types (`template_type`)

| Value | Type | Allowed tags |
|---|---|---|
| 1 | Custom (Tùy chỉnh) | 1, 2, 3 |
| 2 | Authentication (Xác thực) | 1 |
| 3 | Payment request (Yêu cầu thanh toán) | 1, 3 |
| 4 | Voucher | 1, 2, 3 |
| 5 | Service rating (Đánh giá dịch vụ) | 2 |

### 3.3 Tags (Purpose classification)

| Value | Tag name | Use case |
|---|---|---|
| 1 | TRANSACTION | OTP, order confirmation, payment status |
| 2 | CUSTOMER_CARE | Appointment reminders, service updates, surveys |
| 3 | PROMOTION | Vouchers, discounts, upsell |

**Clinic context:** Our templates are tag 2 (CUSTOMER_CARE) — appointment reminders, prescription delivery notifications.

### 3.4 Template Status Lifecycle

```
PENDING_REVIEW → ENABLE (approved) or REJECT (denied)
ENABLE → DISABLE (deactivated) → DELETE
REJECT → (edit via API) → PENDING_REVIEW → ...
```

| Status | Meaning |
|---|---|
| `PENDING_REVIEW` | Awaiting Zalo review |
| `ENABLE` | Approved, can send |
| `REJECT` | Rejected, can edit and resubmit |
| `DISABLE` | Deactivated |
| `DELETE` | Removed from system |

### 3.5 Template Quality

| Quality | Meaning |
|---|---|
| `HIGH` | Good — low negative feedback |
| `MEDIUM` | Normal |
| `LOW` | At risk of DISABLE |
| `UNDEFINED` | Not enough data yet |

---

## 4. Template Components

Templates have three sections: **header**, **body**, **footer**. Each section contains components.

### 4.1 Component Types

| # | Component | Section | Description |
|---|---|---|---|
| 1 | `TITLE` | body | Title text, max 65 chars, max 4 params |
| 2 | `PARAGRAPH` | body | Body text, max 400 chars, max 10 params |
| 3 | `OTP` | body | OTP display, max 10 chars, param type must be OTP(10) |
| 4 | `TABLE` | body | Key-value rows, 2–8 rows |
| 5 | Attachment | header | Image file reference (`type` + `media_id`) |
| 6 | `LOGO` | header | Light/dark mode logos (each is an Attachment) |
| 7 | `IMAGES` | header | 1–3 image attachments |
| 8 | `BUTTONS` | footer | 1–2 action buttons |
| 9 | `PAYMENT` | body | Bank transfer info with QR |
| 10 | `VOUCHER` | body | Voucher card with code, dates, conditions |
| 11 | `RATING` | body | Service rating widget |

### 4.2 Component Syntax

#### TITLE
```json
{ "TITLE": { "value": "Xác nhận lịch hẹn" } }
```
- Min 9 chars, max 65 chars. Max 4 params.

#### PARAGRAPH
```json
{ "PARAGRAPH": { "value": "Xin chào <customer_name>, lịch hẹn của bạn vào <date>." } }
```
- Min 9 chars, max 400 chars. Max 10 params.

#### OTP
```json
{ "OTP": { "value": "<otp>" } }
```
- Min 1 char, max 10 chars. Param type must be `12` (OTP).

#### TABLE
```json
{
  "TABLE": {
    "rows": [
      { "title": "Mã đơn", "value": "<order_code>", "row_type": 1 },
      { "title": "Trạng thái", "value": "<status>" }
    ]
  }
}
```
- 2–8 rows. `title`: fixed text only (3–36 chars). `value`: fixed or param (3–90 chars).
- `row_type` (optional): 0=none, 1=success, 2=update, 3=warning, 4=error, 5=basic.

#### LOGO
```json
{
  "LOGO": {
    "light": { "type": "IMAGE", "media_id": "xxx" },
    "dark":  { "type": "IMAGE", "media_id": "yyy" }
  }
}
```

#### IMAGES
```json
{
  "IMAGES": {
    "items": [
      { "type": "IMAGE", "media_id": "xxx" }
    ]
  }
}
```
- 1–3 images. Each is an Attachment object.

#### BUTTONS
```json
{
  "BUTTONS": {
    "items": [
      { "type": 1, "title": "Xem chi tiết", "content": "https://example.com" }
    ]
  }
}
```
- 1–2 buttons. `title`: fixed text only (5–30 chars).

**Button types:**

| type | Action |
|---|---|
| 1 | Go to business page (URL) |
| 2 | Phone call |
| 3 | Go to OA info page |
| 4 | Open Zalo Mini App |
| 5 | Open business app |
| 7 | Go to web/Zalo Mini App (other) |
| 9 | Go to OA article |
| 10 | Copy text |
| 11 | Pay now |
| 12 | View details |
| 13 | View e-invoice |
| 14 | Download app CTA |

> Type 6 (product distribution page) deprecated after 2026-03-16, auto-migrated to type 7.

#### PAYMENT
```json
{
  "PAYMENT": {
    "bank_code": "970425",
    "account_name": "Lê Huỳnh Minh Trí",
    "bank_account": "31231902930129",
    "amount": "<amount>",
    "note": "<transfer_note>"
  }
}
```
- `bank_code`: BIN code (fixed). `account_name`/`bank_account`: fixed text.
- `amount`: fixed (2,000–500,000,000) or param type 14 (VNĐ).
- `note`: optional, fixed or param type 15 (Bank transfer note, max 90 chars).

#### VOUCHER
```json
{
  "VOUCHER": {
    "name": "Giảm 70.000đ",
    "condition": "Cho đơn hàng trên 200K",
    "voucher_code": "<code>",
    "start_date": "<start>",
    "end_date": "<end>"
  }
}
```
- `name`: max 30 chars. `condition`: max 40 chars. `voucher_code`: max 25 chars (param type 4).
- Dates: param type 11 (Thời gian) or fixed datetime format.

---

## 5. Parameter Types

Parameters are placeholders like `<customer_name>` used inside components. Each must be declared in the `params` array with a type.

| Value | Param type | Max length |
|---|---|---|
| 1 | Customer name (Tên khách hàng) | 30 |
| 2 | Phone number (Số điện thoại) | 15 |
| 3 | Address (Địa chỉ) | 200 |
| 4 | Code (Mã số) | 30 |
| 5 | Custom label (Nhãn tùy chỉnh) | 30 |
| 6 | Transaction status (Trạng thái giao dịch) | 30 |
| 7 | Contact info (Thông tin liên hệ) | 50 |
| 8 | Gender/Title (Giới tính / Danh xưng) | 5 |
| 9 | Product/Brand name (Tên sản phẩm / Thương hiệu) | 200 |
| 10 | Quantity/Amount (Số lượng / Số tiền) | 20 |
| 11 | Time (Thời gian) | 20 |
| 12 | OTP | 10 |
| 13 | URL | 200 |
| 14 | Currency VNĐ (Tiền tệ) | 12 |
| 15 | Bank transfer note | 90 |

---

## 6. Template Management APIs

All template APIs use base URL: `https://business.openapi.zalo.me`

### 6.1 Create Template

```
POST /template/create
Content-Type: application/json
access_token: <token>  (header)
```

**Daily limit:** 100 requests/day

**Body:**

| Field | Type | Required | Description |
|---|---|---|---|
| `template_name` | string | yes | 10–60 chars |
| `template_type` | integer | yes | 1–5 (see §3.2) |
| `tag` | string | yes | "1", "2", or "3" (see §3.3) |
| `layout` | object | yes | `{ header, body, footer }` — each contains `components[]` |
| `params` | array | no | Param declarations `[{ name, type, sample_value }]` |
| `note` | string | no | Review note, 1–400 chars |
| `tracking_id` | string | yes | Partner-defined tracking ID |

**Response:** Returns `template_id`, `status: "PENDING_REVIEW"`, `price_sdt`, `price_uid`, `preview_url`.

### 6.2 Edit Template

```
POST /template/edit
```

Same as create, plus required `template_id` field. Only works on `REJECT` status templates.
**Daily limit:** 100 requests/day.

### 6.3 Upload Image

```
POST /upload/image
Content-Type: form-data/multipart
access_token: <token>  (header)
Body: file=<binary>
```

- Formats: JPG, PNG. Max 500 KB.
- Logo: PNG only, 400×96 px.
- Images: JPG/PNG, 16:9 ratio.
- Monthly limit: 5000 images per app.
- Returns: `{ data: { media_id: "xxx" } }`

### 6.4 Other Template APIs (endpoints known, not fully documented here)

| API | Endpoint | Method |
|---|---|---|
| List templates | `/template/list` | GET |
| Get template detail | `/template/detail` | GET |
| Get sample data | `/template/sample-data` | GET |
| Get customer ratings | `/template/rating` | GET |

---

## 7. Sending Messages via SĐT (Phone Number)

### 7.1 Send Template Message

```
POST https://business.openapi.zalo.me/message/template/sdt
Content-Type: application/json
access_token: <token>  (header)
```

**Body:**

```json
{
  "phone": "84900000000",
  "template_id": "12345",
  "template_data": {
    "params": {
      "customer_name": "Nguyễn Văn A",
      "date": "15/04/2026"
    }
  },
  "tracking_id": "clinic_1712500000000"
}
```

> **Note:** Phone format is without `+` prefix — e.g. `84900000000` not `+84900000000`.

### 7.2 Get Delivery Status

```
GET https://business.openapi.zalo.me/message/status?message_id=<id>
access_token: <token>  (header)
```

Returns delivery status for a previously sent SĐT message.

### 7.3 Get Sending Quota

```
GET https://business.openapi.zalo.me/message/quota
```

Returns current SĐT sending quota for the OA.

### 7.4 Get Sending Quality

Returns current quality rating of the OA's SĐT sending.

---

## 8. Sending Messages via UID (OA API)

Used when the patient follows the OA and we have their `zalo_user_id`.

### 8.1 Send Text (Customer Service window)

```
POST https://openapi.zalo.me/v3/oa/message/cs
```

```json
{
  "recipient": { "user_id": "<zalo_user_id>" },
  "message": { "text": "Xin chào, lịch hẹn của bạn..." }
}
```

> **Constraint:** Only works within 48h of the user's last interaction with the OA (customer service window).

### 8.2 Send Template via UID

```
POST https://openapi.zalo.me/v3/oa/message/template
```

Uses the same template structure but targets by UID instead of phone.

---

## 9. Webhook Events

Events are sent to the registered webhook URL. Always respond 200 immediately.

### Message delivery events (SĐT)

| Event | Description |
|---|---|
| User received SĐT message | Delivery confirmation |
| Quota change | SĐT sending quota updated |

### Message events (UID)

| Event | Description |
|---|---|
| `user_send_text` | User sends text message to OA |
| `user_received_message` | Delivery confirmation |
| `user_read_message` | User opened the message |
| `oa_send_text` | OA sent a message (echo) |

### Template management events

| Event | Description |
|---|---|
| Template status change | `PENDING_REVIEW` → `ENABLE` or `REJECT` |
| Template quality change | Quality rating updated |
| Rating response | User responded to service rating template |
| Journey expired/billed | Journey lifecycle events |

---

## 10. Key Differences: SĐT vs UID Sending

| Aspect | SĐT (phone) | UID (user_id) |
|---|---|---|
| API base | `business.openapi.zalo.me` | `openapi.zalo.me` |
| Requires OA follow | No | Yes |
| Cost | Higher (`price_sdt`) | Lower (`price_uid`) |
| Template required | Always | Always for proactive; text OK in CS window |
| Phone format | `84xxxxxxxxx` (no +) | N/A — uses user_id |
| Use case | Cold outreach, patients without OA connection | Engaged patients who follow the OA |

---

## 11. Clinic-Specific Notes

- **Primary delivery:** SĐT path via `sendTemplate()` — most patients don't follow OA.
- **Secondary delivery:** UID path via `sendText()` — for patients with linked `zalo_contact_id`.
- **Template tag:** Most clinic messages are tag 2 (CUSTOMER_CARE) — appointment reminders, prescription notifications.
- **Access token:** Managed via `config.zalo.accessToken()` — tokens expire and need refresh (OA OAuth flow).
- **Current implementation:** See `backend/src/shared/zalo/send.ts` for `sendText()` and `sendTemplate()`.
- **Webhook handler:** See `backend/src/services/zalo/webhook.ts` — currently handles `user_send_text` only.

---

## 12. Authentication & Access Tokens (OAuth v4)

All Zalo OA APIs (both OA API and ZBS) require an **Access Token** obtained via OAuth v4.

### 12.1 Key Concepts

| Term | Description | Lifetime |
|---|---|---|
| **Authorization Code** | One-time code from OA admin granting app access | 10 minutes |
| **Access Token** | Bearer token for API calls | **25 hours** |
| **Refresh Token** | One-time-use token to get a new Access Token + new Refresh Token | **3 months** |
| **Code Verifier** | PKCE random string (43 chars, mixed case + digits) | Per-request |
| **Code Challenge** | `Base64(SHA-256(ASCII(code_verifier)))` — sent with auth URL | Per-request |

### 12.2 Initial Token Acquisition (OAuth v4 flow)

**Step 1 — Generate PKCE pair:**
```
code_verifier  = random 43-char string (A-Z, a-z, 0-9)
code_challenge = Base64.encode(SHA-256.hash(ASCII(code_verifier)))
```
Each request must use a **different** code_verifier.

**Step 2 — Build authorization URL** on Zalo for Developers portal:
- Set callback URL and code_challenge
- Select required permission scopes

**Step 3 — OA admin visits the URL**, selects OA, clicks "Cho phép" (Allow).
Browser redirects to callback:
```
https://yourdomain.com/callback?code=<AUTHORIZATION_CODE>&oa_id=<OA_ID>
```

**Step 4 — Exchange auth code for tokens:**

```
POST https://oauth.zaloapp.com/v4/oa/access_token
Content-Type: application/x-www-form-urlencoded
secret_key: <your_secret_key>  (header)

Body (URL-encoded):
  code=<authorization_code>
  app_id=<your_app_id>
  grant_type=authorization_code
  code_verifier=<your_code_verifier>
```

**Response:**
```json
{
  "access_token": "RfBh5NdqsWzhcX8bDDe...",
  "refresh_token": "L2Y2BO9Prn_I1SkM08T4J99...",
  "expires_in": "90000"
}
```

### 12.3 Refreshing Access Token

Access tokens expire after 25 hours. Use the refresh token to get a new pair:

```
POST https://oauth.zaloapp.com/v4/oa/access_token
Content-Type: application/x-www-form-urlencoded
secret_key: <your_secret_key>  (header)

Body (URL-encoded):
  refresh_token=<your_refresh_token>
  app_id=<your_app_id>
  grant_type=refresh_token
```

**Response:** Same structure — new `access_token` + new `refresh_token`.

**Critical rules:**
- Refresh token is **single-use** — after successful refresh, the old refresh token is invalidated and a new one is returned.
- The refresh loop can continue indefinitely as long as you keep refreshing before the 3-month expiry.
- If the refresh token expires (not used within 3 months), you must redo the full OAuth flow (Steps 1–4).

### 12.4 Alternative: Zalo API Explorer (Manual)

For development/testing, you can get tokens manually:
1. Go to Zalo for Developers → Tools & Support → API Explorer
2. Select your App → OA Access Token → Select OA → Allow
3. Copy the access token and refresh token

**Clinic context:** Production uses the OAuth v4 flow with automated refresh. `config.zalo.accessToken()` handles this. The `secret_key` and `app_id` are stored in env vars loaded via `shared/config.ts`.

---

## 13. API Error Codes

Common Zalo API error patterns:

| Error code | Meaning |
|---|---|
| 0 | Success |
| -201 | Invalid access token |
| -204 | OA not authorized |
| -210 | Rate limited (429) |
| -216 | Template not found or not ENABLE |
| -230 | Invalid phone number |

> Error codes may vary. Always check `error` field in response. Non-zero = failure.

---

## References

- Main docs: `https://developers.zalo.me/docs/zbs-template-message/`
- Template creation: `https://developers.zalo.me/docs/zbs-template-message/quan-ly-template/template-api/tao-template`
- Components list: `https://developers.zalo.me/docs/zbs-template-message/quan-ly-template/bat-dau/danh-sach-components`
- OA API (UID sending): `https://developers.zalo.me/docs/api/official-account-api/`
- OAuth & Access Token: `https://developers.zalo.me/docs/api/official-account-api/bat-dau/xac-thuc-va-uy-quyen-cho-ung-dung`
