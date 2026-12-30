# Welsh occupation-deposit workflow (review branch)

Status: **not merged, not deployed, migration not applied to production.**

## What it does
- Each tenancy gets a **Deposit** section (button on the tenant card). The old deposit fields moved there from the tenancy form.
- It records:
  - whether a deposit was taken: yes, no (explicitly confirmed), or not recorded
  - amount, scheme and reference
  - the date the deposit was **first paid to the landlord or agent** (`deposit_date`, reused)
  - the protection date
  - the landlord named on the contract: an organisation company or a typed name, never pre-filled
  - the scheme certificate, stored separately from evidence of service
- Recipients: each joint contract-holder and each person who paid on their behalf, recorded separately. For each one: date given, how it was given, and linked evidence.
- An explicit tick confirms the recipient list is complete. Adding or removing a person clears that tick automatically.
- Evidence files can cover several people. Each file has a checklist:
  - required information including the landlord's signed certificate (SI 2022/250 reg 3)
  - the scheme's explanatory information
- Status is worked out **only** by the database views `tenancy_deposit_status` and `deposit_recipient_status`.
  - Payment day = day 1, deadline = payment date + 29 days, for both protection and service. Dates only, using today's date in Europe/London.
  - Statuses: `not_recorded`, `no_deposit`, `payment_date_unknown`, `open`, `overdue`, `recorded_on_time`, `recorded_late`, `manual_review`.
  - A certificate, a blank list, or missing evidence never counts as done.
- Manual review instead of guessing:
  - a `deposit_date` that existed before this change (its meaning was undefined)
  - payment before 1 Dec 2022 (transitional)
  - a protection or service date before payment, or in the future
  - "no deposit" recorded alongside deposit details
- Open, overdue and check-now deposits appear in Alerts. Recorded ones don't.

## Files
- `supabase/migrations/20261208120000_wales_deposit_workflow.sql`: additive migration (columns, 3 tables, RLS, trigger, views)
- `src/App.jsx`: `DepositSheet` and helpers, tenant card, alerts, tenancy form
- `tests/deposit/`: database tests in a throwaway in-memory Postgres with fictional data (`npm run test:deposit`)

## Before going live
1. Review the wording and the legal reading (s.45 Renting Homes (Wales) Act 2016; SI 2022/250).
2. Apply the migration to production. The app's deposit section shows "not set up yet" until this is done.
3. Check the 2 existing tenancies whose `deposit_date` gets flagged for review.
