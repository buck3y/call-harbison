# Family Property Transition — Operator Runbook

Page: `/sell-loved-ones-house` (old `/sell-parents-house` redirects here) · Partner short link: `/family?ref=<slug>` · Printable leave-behind: `/family-property-guide` (noindex)

## 1. Database
1. Nothing to run by hand: the site's own database applies `database/schema.sql` and every file in
   `database/migrations/`, 002 included, when it starts (docs/VPS.md).
2. Views: `v_funnel`, `v_cost_per_stage`, `v_partner_results`, `v_uncontacted`. Monthly spend is entered in HQ →
   Partners ("Record monthly ad spend").

## 2. Partner links
Each partner gets `callharbison.com/family?ref=<slug>`. Add a partner in HQ → Partners ("Add or update a partner");
the list starts empty. (002 once seeded six prospect names; `20261128120000_unseed_partners.sql` removes each of
them that nobody changed and no lead came through.) The site converts `ref` into
`utm_source=<slug>&utm_medium=referral&utm_campaign=family_transition`, stores it 90 days, and the lead lands with
`channel=partner`, with or without a partner row; the scoreboard counts it once a partner with that slug is added.
**Resource relationships only — no per-referral payments** without California real-estate counsel / broker sign-off (DRE unlicensed-compensation rules, RESPA, and health-care anti-referral rules for care providers).

## 3. Tracking
- `GTM_ID` → container. dataLayer events emitted: `lead_form_view`, `lead_form_start`, `lead_form_step_complete`, `lead_form_submit`, `lead_form_success`, `generate_lead` (with `form_type`), `phone_click`, `call_click`, `cta_click`, `video_play`.
- Google Ads primary conversion should be **qualified lead**, imported offline from Supabase using stored `gclid` — not raw form fills.
- First touch persists 90 days in localStorage (gclid window); last touch per session.

## 4. Speed to lead
- `TWILIO_*` + `LEAD_ALERT_SMS` → lead gets a text in seconds, staff get an alert. **A2P 10DLC registration is required first and can take 1–3 weeks — start it day 1.**
- Until Twilio is live: Resend email alert + `v_uncontacted` view.

## 5. Videos
Upload to YouTube, paste IDs into `src/family.mjs` (`heroVideo.id`, `videos[n].id`), rebuild. VideoObject schema is added automatically.

## 6. Google Ads rules (housing category)
Search only at launch. Location: Bakersfield / Kern County / radius. **No** age, gender, parental-status, or ZIP targeting; no audiences based on health, care facilities, or facility geofences.

## 7. Compliance notes baked into the page
- Direct purchase disclosure: Harbison is the buyer, not the family's agent; license disclosed in writing.
- Form asks relationship/authority; never medical info.
- Pipeline field `authority_confirmed` must be true before an offer goes out (owner, POA covering real estate, trustee, or conservator).
