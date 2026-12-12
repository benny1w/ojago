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

## What else is built in

- **Stars and ratings.** Buyers earn stars on finished orders of at least a set amount (default ₦3,000 of items, 1 star) and spend a set number (default 10) for money off (default ₦500). You pay for the discount out of your service fee. The shop still earns the full item price and the rider the full delivery fee. All four numbers are in Admin → Settings → Stars. Buyers can rate the shop (and rider) after an order, and averages show on products and shop cards.

- **Shop open/closed:** vendors switch their shop open or closed and can set daily opening hours (Nigerian time) in **My shop → Shop & payout**. Buyers cannot order from a closed shop.
- **Delivery fee by distance:** the fee is the base delivery fee plus a price per km, rounded up to the next ₦50 (Admin → Settings). Vendors save their shop location with one tap; buyers tap "Use my location" at checkout. A shop with no saved location only charges the base fee.
- **Live rider map:** riders share their location while they have an active delivery. Buyers tap **Track rider** to see the shop, their address and the rider moving, with a time estimate. The map uses Leaflet and OpenStreetMap tiles from unpkg.com, which is fine for small traffic. For heavy use, switch to a paid tile provider.
- **Order history and Order again** in each customer's account.
- **Support chat:** a chat bubble on every page for logged-in users. You answer in **Admin → Support**.
- **Forgot password:** the person taps "Forgot password?", you see the request in **Admin → Users** (red badge), tap **Create reset code**, and send the 6-digit code by WhatsApp. Put your WhatsApp number in Admin → Settings so the page links to it.
- **Alerts:** a sound plays while the site is open (new order for vendors, new delivery for riders, order updates for buyers, payments and messages for you). Install the app to the phone's home screen and tap **Turn on phone alerts** to also get notifications when the page is closed. On iPhone this only works after the site is added to the Home Screen (iOS 16.4 or newer).
- **Install as an app (PWA):** Install app button in the account menu and the footer.
- **Admin charts:** orders and money paid in for the last 14 days, and a Best shops table.

## Google Maps for addresses (optional)

Without a key, address search and "use my current location" use free OpenStreetMap data, which is weak on Nigerian streets. With a Google Maps key you get HeyFood-quality results. Paste the key in **Admin → Settings → Google Maps key** (no redeploy needed), or set the `GOOGLE_MAPS_KEY` environment variable. In Google Cloud: create a project, turn on billing, enable **Places API (New)** and **Geocoding API**, create an API key, and restrict it to your site (HTTP referrers, e.g. `https://ojago.onrender.com/*`) and to those two APIs. As of December 2026 Google gives 10,000 free requests per month for each of these services (address search, place details, geocoding), then charges per 1,000. Check the current prices at developers.google.com/maps/billing-and-pricing. Set a budget alert and a daily quota cap in Google Cloud to be safe. If Google ever fails, the site falls back to the free search automatically.

**No credit card? Use Geoapify.** Sign up free at geoapify.com (no card, 3,000 requests a day, commercial use allowed, with a small "Powered by Geoapify" credit that OjaGo shows for you), create a project, and paste its API key in **Admin → Settings → Geoapify key** (or set `GEOAPIFY_KEY`). Order of use: Google key, then Geoapify key, then the basic free search. Long pasted addresses are retried in shorter forms (dropping estate and plot numbers), and buyers can always choose "Use this address as I typed it".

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
