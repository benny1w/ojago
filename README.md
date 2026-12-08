# ShopHub — multi-vendor marketplace MVP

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
| Rider app | `/rider?t=<token>` (copy link from Admin → Riders) |

## Environment variables

| Name | Default | Purpose |
|------|---------|---------|
| `PORT` | 3000 | Port |
| `ADMIN_PASSWORD` | admin123 | **Change this** |
| `SITE_NAME` | ShopHub | Brand name |
| `DELIVERY_FEE` | 1500 | Flat delivery fee (₦) per vendor order, paid to the rider |
| `AUTO_APPROVE` | off | Set `1` to approve vendors automatically |
| `DATA_DIR` | ./data | Database + uploaded images (use a persistent disk in production) |

## Order flow

1. Buyer checks out → one order per vendor, shows the vendor's bank details + WhatsApp button.
2. Buyer pays the vendor and sends proof → vendor taps **I received payment**.
3. Vendor taps **Ready for pickup**.
4. Admin assigns a rider → rider taps **Picked up** → **Delivered**.
5. Buyer can track with the order code.

## Running ads

Every product has a shareable link with rich previews (Facebook/WhatsApp/TikTok): `/p/<id>?src=facebook`.
Use `?src=tiktok`, `?src=instagram`, etc. Admin → Overview shows visits, orders and conversion per source.

## Making money

- Charge vendors for **featured placement** (Admin → Products → Feature) and run ads for them.
- Charge a monthly/listing fee for vendor approval.
- Keep a cut of the delivery fee.

## Before going live

- Host on a server with a persistent disk (Railway, Render, a VPS) and put HTTPS in front (Cloudflare / Nginx).
- The JSON file database is fine for an MVP (hundreds of vendors). Move to Supabase/Postgres when traffic grows.
- Add payment-proof upload and Paystack escrow if you later want to hold funds.
