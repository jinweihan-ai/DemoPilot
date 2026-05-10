# Pawprint Studio dev-store setup

A 60-minute walkthrough to get the Shopify side ready for the Call My Agent demo.

## 0. Prereqs

- Shopify Partner account (free): https://partners.shopify.com
- Free product photos: https://unsplash.com (search "dog tag", "pet portrait")

## 1. Create the dev store (5 min)

1. Partners dashboard → **Stores** → **Add store** → **Development store**
2. Name: `Pawprint Studio`
3. Store URL: `pawprint-studio-dev.myshopify.com` (or whatever's available — note it down)
4. Purpose: **Build a new app or theme for a client**
5. Default theme: leave as **Dawn** (cleanest, no clutter)

## 2. Add 3 products (15-20 min)

Add via **Products → Add product**. Don't worry about realistic pricing.

### Product A: Walnut Wooden ID Tag (the hero — gets the walkthrough video)

| field | value |
|---|---|
| Title | `Walnut Wooden ID Tag` |
| Description | "Hand-engraved walnut pet ID tag. Add your pet's name and your phone number — engraving included." |
| Price | $24.00 |
| Inventory | tracked, qty **28** |
| Variants | Two: "Standard (1.5\")" and "Large (2\")" — qty 18 + 10 |
| Image | Unsplash search "wooden dog tag" |

### Product B: Custom Pet Portrait T-Shirt

| field | value |
|---|---|
| Title | `Custom Pet Portrait T-Shirt` |
| Price | $35.00 |
| Inventory | qty 14 |
| Image | Unsplash "pet portrait shirt" |

### Product C: Engraved Pet Bowl

| field | value |
|---|---|
| Title | `Engraved Stainless Pet Bowl` |
| Price | $19.00 |
| Inventory | qty 22 |
| Image | Unsplash "personalized pet bowl" |

## 3. Wire up customization for Product A (15 min)

The hero product needs three customer-input fields so the walkthrough video has something to record. Shopify's Dawn theme supports **line-item properties** but you have to add the inputs to the product template.

### 3a. Open the theme editor

Online Store → **Themes** → **Customize** (on Dawn).

### 3b. Use a Liquid edit (cleanest)

Online Store → **Themes** → **Actions** ▸ **Edit code** → open `sections/main-product.liquid`.

Find the `<product-form>` block (search "product-form" in the editor). Inside the `<form>` element, BEFORE the `<button type="submit">`, paste:

```liquid
{%- if product.handle == 'walnut-wooden-id-tag' -%}
  <fieldset style="margin: 16px 0; border: 1px solid #ddd; padding: 12px;">
    <legend style="font-weight: 600;">Personalize your tag</legend>

    <label for="prop-pet-name" style="display:block; margin-top:8px;">Pet's name</label>
    <input
      type="text"
      id="prop-pet-name"
      name="properties[Pet Name]"
      placeholder="e.g. Biscuit"
      required
      style="width:100%; padding:8px; margin-top:4px;" />

    <label for="prop-phone" style="display:block; margin-top:8px;">Phone number on tag</label>
    <input
      type="tel"
      id="prop-phone"
      name="properties[Phone Number]"
      placeholder="e.g. 555-123-4567"
      required
      style="width:100%; padding:8px; margin-top:4px;" />

    <label for="prop-font" style="display:block; margin-top:8px;">Font</label>
    <select
      id="prop-font"
      name="properties[Font]"
      style="width:100%; padding:8px; margin-top:4px;">
      <option value="Great Vibes">Great Vibes</option>
      <option value="Dancing Script">Dancing Script</option>
      <option value="Alex Brush">Alex Brush</option>
    </select>
  </fieldset>
{%- endif -%}
```

Save. Open the storefront page for the walnut ID tag — you should see three input fields above the Add-to-Cart button.

### 3c. Verify

Add the product to cart with name="Biscuit", phone="555-123-4567", font="Great Vibes". On the cart page you should see those values listed under the line item.

## 4. Create the Custom App (gets the admin API token) (5 min)

This is what DemoPilot will use to read inventory + orders.

1. Admin → **Settings** → **Apps and sales channels**
2. **Develop apps** (top right) → **Allow custom app development** if prompted
3. **Create an app** → name: `DemoPilot CS Agent`
4. **Configure Admin API scopes**:
   - `read_products`
   - `read_inventory`
   - `read_orders`
   - `read_customers`
5. **Install app**
6. **API credentials** tab → **Reveal token once** → copy the `shpat_...` token

**Set the env var locally:**

```bash
export SHOPIFY_STORE_DOMAIN="pawprint-studio-dev.myshopify.com"
export SHOPIFY_ADMIN_TOKEN="shpat_..."   # do NOT commit
```

## 5. Create a mock order (10 min)

Demo Q2 ("can I return order #1024?") needs a real order to look up.

1. Admin → **Orders** → **Create order**
2. Customer: create a fake one (e.g. "Alex Demo, alex@example.com")
3. Add 1× Walnut Wooden ID Tag
4. Mark as **Paid** then **Fulfill items** with a fake tracking number
5. **Order details** page → Shopify auto-assigns an order name like `#1001`. Note it down.
6. To make the demo deterministic: in `demos/pawprint-studio/questions.json`, change the `expectedSMS` reference from `#1024` to whatever order number you got.

## 6. Smoke test (5 min)

From the **DemoPilot repo root** (`cd /Users/bytedance/DemoPilot` or wherever you cloned):

```bash
pnpm --filter demopilot build
node packages/cli/dist/shopify/smoke.js
```

Expected output:

```
[smoke] Connecting to demopilot-test-store.myshopify.com...
[smoke] Searching products matching "walnut"...
[smoke] ✓ Product: "Walnut Wooden ID Tag"
[smoke]   Handle: walnut-wooden-id-tag
[smoke]   Inventory: 28 units across 2 variant(s)
[smoke]     - Standard (1.5"): 18
[smoke]     - Large (2"): 10
[smoke] Checking for any test orders...
[smoke] ✓ Found 1 order(s):
[smoke]     #1001 (financial: paid)
[smoke] All checks passed. Shopify wiring is ready.
```

Common failure modes:
- **`Missing env vars`** → you forgot to set `SHOPIFY_STORE_DOMAIN` / `SHOPIFY_ADMIN_TOKEN`, or you opened a new shell that doesn't have them. Source your zshrc or re-export.
- **`401 / 403`** → the admin token is wrong, expired, or the custom app is missing scopes. Recreate the custom app with all four scopes from step 4.
- **`Did you add "Walnut Wooden ID Tag"?`** → step 2 wasn't done. The product handle needs to contain "walnut" somewhere.
- **`No orders yet`** → step 5 wasn't done. Create a mock order.

If everything is green, Shopify wiring is good and you're unblocked.

## 7. Record the walkthrough video (10 min — after store is built)

This produces the JSON recipe that Q3 replays. Run this from the repo root:

```bash
node packages/cli/dist/cli.js record \
  "Demo personalizing a pet ID tag on Pawprint Studio. \
Steps: (1) Navigate to the Walnut Wooden ID Tag product page \
(/products/walnut-wooden-id-tag). (2) Type 'Biscuit' into the \
'Pet's name' input. (3) Type '555-123-4567' into the 'Phone number on tag' \
input. (4) Select 'Great Vibes' from the Font dropdown. \
(5) Click 'Add to cart'. (6) End on the cart page showing the \
personalization line items. Then emit done." \
  --url "https://${SHOPIFY_STORE_DOMAIN}/products/walnut-wooden-id-tag" \
  --out demos/pawprint-studio/recipes/personalize-walnut-id-tag.json
```

This generates the script JSON. Test it with `run`:

```bash
node packages/cli/dist/cli.js run \
  --script demos/pawprint-studio/recipes/personalize-walnut-id-tag.json \
  --out /tmp/walnut-preview.mp4 \
  --format tiktok --viewport 800x720 \
  --voiceover --voice-provider openai --voice nova
```

Watch `/tmp/walnut-preview.mp4`. If the customization fields are visible and the cart shows the personalization values, the visual half of the demo is done. The same recipe is what Q3 will replay live during the hackathon.

## Done

After this checklist:
- ✅ Dev store with 3 products + 1 customizable hero
- ✅ Admin API token in env var
- ✅ A real order to look up for Q2
- ✅ Recipe JSON for Q3 ready to replay

Remaining DemoPilot work (I write this):
- AgentPhone inbound webhook (`packages/cli/src/agentphone/voice-handler.ts`)
- Async queue + R2 video hosting
- SMS outbound
- `demopilot serve` daemon that ties it all together

Telegram me / message me when you finish steps 1-6 above and we'll wire up the phone half.
