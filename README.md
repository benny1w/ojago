# OjaGo — multi-vendor marketplace

Vendors sign up and upload products. You run ads to the store. Buyers order, pay the vendor directly (bank transfer), and your riders deliver.

Zero dependencies. Needs Node.js 18+.

## Run

```bash
ADMIN_PASSWORD=choose-a-strong-one SITE_NAME="YourBrand" node server.js
```

Open http://localhost:3000

| Page | URL |
|------|-----|
| Store | `/` |
| Vendor dashboard (signup/login) | `/vendor` |
| Admin | `/admin` |
| Rider page | `/rider` (log in with your normal account, then sign up as a rider) |

## Environment variables

| Name | Default | Purpose |
|------|---------|---------|
| `PORT` | 3000 | Port |
| `ADMIN_PASSWORD` | admin123 | **Change this** |
| `SITE_NAME` | OjaGo | Brand name |
| `DELIVERY_FEE` | 1500 | Starting delivery fee (₦). After that, change it any time in **Admin > Settings** |
| `AUTO_APPROVE` | off | Set `1` to approve vendors automatically |
| `DATA_DIR` | ./data | Database + uploaded images, used only when Supabase is not set (needs a persistent disk) |
| `SUPABASE_URL` | none | Your project URL, like `https://abcd1234.supabase.co`. Turns on Supabase storage |
| `SUPABASE_SERVICE_KEY` | none | The **secret / service_role** key (never the anon key). Keep it out of GitHub |
| `SUPABASE_BUCKET` | uploads | Name of the public storage bucket for photos (created automatically) |

## Save data in Supabase (works on free hosts like Render)

Free hosts wipe local files when the app restarts. With Supabase set, vendors, products, orders and photos are saved there and nothing is lost.

1. In Supabase, create a project (or open an existing one).
2. Open **SQL Editor**, click **New query**, paste everything from `supabase.sql`, and press **Run**.
3. Open **Project Settings > API** and copy the Project URL and the secret (service_role) key.
4. On your host, add `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`. Do not set `DATA_DIR`.
5. Deploy. The startup log says `data: Supabase`. If the keys are wrong or Supabase is down, the app refuses to start instead of running with empty data.

Run **one copy** of the app only. Two copies at once would overwrite each other's saves.

## Uptime pings

`/health` answers `ok` immediately. Point your uptime monitor at `https://yourdomain/health` so a free host stays awake. It also touches Supabase about once an hour.

## Accounts

Everybody signs up once as a **customer** (name, email, phone, password) and logs in with email or phone. From the account menu they can also tap **Become a vendor** (shop name, address, bank) or **Become a rider** (bike or car, area, bank). Admin approves new vendors and riders. One login works on the store, `/vendor` and `/rider`.

## Order flow (money goes through you, like HeyFood)

1. Customer logs in, picks **Delivery** or **Pickup**, and sees Subtotal, **Service fee** (default 15%), Delivery fee and Total. One shop per order.
2. Customer transfers the total to **your account** (set in Admin → Settings; orders stay closed until you set it) and taps **I've paid**.
3. You check your bank and tap **Confirm payment received** in Admin → Orders.
4. The shop taps **Accept order**, then **Ready**.
5. Delivery: riders see accepted orders on the rider page (with a sound alert). The first rider to tap **Accept** gets it, collects it when ready, and taps **Delivered**. Pickup: the shop taps **Buyer collected it**.
6. Admin → Payouts shows what you owe: the shop gets the item price, the rider gets the delivery fee, and you keep the service fee. Pay them from your bank, then tap **Mark as paid**.

Settings you can change any time in Admin → Settings: your receiving account, service fee percent, delivery fee.

## Running ads

Every product has a shareable link with rich previews (Facebook/WhatsApp/TikTok): `/p/<id>?src=facebook`.
Use `?src=tiktok`, `?src=instagram`, etc. Admin → Overview shows visits, orders and conversion per source.

## Making money

- Charge vendors for **featured placement** (Admin → Products → Feature) and run ads for them.
- Charge a monthly/listing fee for vendor approval.
- The service fee is your cut on every order.

## Before going live

- Host on Render, Railway or a VPS with HTTPS in front. Either use Supabase (above) or attach a persistent disk.
- All data is stored as one document, which is fine for an MVP (hundreds of vendors). Split it into proper Postgres tables when traffic grows.
- You hold customers' money until you pay out, so pay shops and riders on time and start small. Paystack dedicated accounts can later confirm payments automatically.
