# Books (QuickBooks-class ledger) — operator notes

Spec: docs/superpowers/specs/2026-10-07-books-app-design.md (program branch). Plan: docs/superpowers/plans/2026-10-07-books-p1-p2-shell-ledger.md.
Shipped in P1+P2: the app shell, permissions, the chart of accounts, the ledger, posting hooks, the back-fill, Trial Balance, General Ledger, Journal. PR 3 added the report set, PR 4 the bank lane, PR 5 payables, PR 6a mileage and 1099, and PR 7a budgets, cash forecast and recurring entries. PR 7b is implemented on branch `codex/finish-site-roadmap-2026-10-16` but is not deployed: inventory, fixed assets, customer statement snapshots/PDFs and marketing ROI (migration 238). Sales tax periods still wait for the Kentucky filing answers. Realty Books sync PR8 is implemented on that branch but not deployed; it stays off until the live dry run is reviewed.

## Inventory, fixed assets, statements and marketing ROI (Books PR 7b)

These pages require the Books app, a started book, `books.view` and `money.view`; edits also require `books.edit`. Assigned-only users cannot open these book-wide pages.

| Page | Behavior |
|---|---|
| Inventory (`/books/inventory`) | Items use integer-milli quantities and recorded unit cost. Receipts, counts, usage, job allocations and losses update stock and post balanced ledger entries; stock cannot go below zero. Archive requires zero on hand. |
| Inventory value (`/books/inventory-value`) | Read-only current value at recorded unit cost, with reorder status. |
| Fixed assets (`/books/fixed-assets`) | Records acquisition through the ledger, posts straight-line depreciation by month, and retires an asset by writing off remaining book value. A later correction uses the normal ledger reversal path. |
| Customer statements (`/books/statements`) | Saves a dated itemized or balance-forward snapshot from A/R and provides a private, project-scoped PDF download. Nothing is emailed or sent. |
| Marketing ROI (`/books/marketing-roi`) | Compares monthly spend by channel against jobs created and ledger income by lead source. Same-month results are directional attribution, not proof of causation. |

### Spreadsheet coverage

The existing connector under Field → Import Sheet supports the four Roofing Books job tabs. Realty Books has its own `/books/realty-sync` flow and worker, separate from Roofing. The 16 data tabs are mapped and synchronized into a Realty-specific row store; Master List and Deal Costing also update typed Realty records, A/R pushes existing RankHub receivables to matching sheet rows, and RankHub's realtor chart is pushed as the source of truth. Five formula-only tabs and formula columns are never written. An owner/admin with the required money permissions links the workbook, reviews a dry run, then enables sync; scheduled passes use Drive version checks, a 15-minute backstop, backoff and Tally's quiet window. Other mapped tabs remain reviewable/editable snapshots and do not automatically create native Books/CRM/Field records or post ledger entries. This code is not deployed. No live workbook rows or dry run were accessed; review a live dry run after deployment before enabling.

## Turning it on for a business (one book = one project)
1. Settings › Apps: Books on for the workspace (403 `app_not_enabled` without it).
2. Books › Settings › Set up this book: contractor (default chart, QuickBooks contractor shape) or real estate (the Realty Books chart of accounts).
3. Books › Settings › Back-fill › Start the ledger (default start 2026-01-01; fixed once chosen). Until then nothing posts.
   Before the start it takes only open items: invoices with a balance, under-paid field A/R rows, and unpaid A/P bills entered in the app. Sheet-synced or imported bills dated before the start are not posted (the sheet's A/P tab has no paid column, so they cannot be told apart from bills paid long ago); insurance payment rows and claim credits post only when dated on or after the start.

## Turning it off
Settings › Apps: Books off stops all posting (the hooks check the app as well as the start date), so CRM and Field money writes are never refused by a closing date or a Books account the user can no longer reach. Turn Books back on and run Books › Settings › Back-fill again from the same start date: it posts what was entered while Books was off and skips everything already posted.

## What posts (source_kind)
| Record | Entry |
|---|---|
| Invoice issued (`finalize`) | `invoice`: [accrual] Dr A/R, Cr income per line account, Cr Sales Tax Payable |
| Payment (`recordPayment`) | `payment`: [both] Dr Undeposited Funds, [accrual] Cr A/R, [cash] Cr income + tax pro-rata |
| Payment reversed / moved | reversal of the `payment` entry (moved: plus a new `payment` on the target) |
| Credit memo applied (`applyCredit`) | `credit`: [accrual] Dr income (+ tax), Cr A/R. Issuing a credit memo posts nothing |
| Invoice voided / deleted | reversal of the `invoice` entry |
| Job Costing row | `cost`: [both] Dr Job Materials / Subcontractors / Job Labor, Cr Uncategorized Costs (revenue bucket: nothing) |
| A/P bill on a job | `bill`: [accrual] Dr expense, Cr A/P; paid: `bill_payment` [accrual] Dr A/P, [cash] Dr expense, [both] Cr bank |
| Company expense | `expense`: unpaid [accrual] Dr expense, Cr A/P; paid on entry [both] Dr expense, Cr bank |
| Field A/R row | `ar`: [accrual] Dr A/R, Cr income; `ar_payment`: [both] Dr Undeposited, [accrual] Cr A/R, [cash] Cr income |
| Removed field line | reversal of its entries. Sheet edits restate (reverse + re-post as the next `source_seq`) |
| Mileage trip (Books › Mileage) | `mileage`: [both] Dr Mileage, Cr Owner's Equity at the IRS rate of the trip date; personal trips post nothing |

## Rules
- Lines never change; corrections are reversals. A reversal cannot be reversed.
- Books › Close: nothing posts on or before the closing date unless a books.close holder gives a reason (logged).
- A refused post (closed period, missing account) refuses the money write that caused it.
- Permissions: books.view / books.edit / books.close. Members view and edit; owner and admin close. Accountant preset = viewer + books.view, money.view, documents.view (Team › invite).
- Audit Log type "Books": every post, reversal, closing-date change, override, chart seed and back-fill.

## Reports (Books PR 3)
Books › Reports › All Reports (`/books/reports`) lists them; the spec paths `/books/reports/<key>` redirect. Every report is read-only: it reads posted entries, nothing is posted, restated or sent.
| Key | Page | Notes |
|---|---|---|
| `pl` | `/books/profit-loss` | Income, COGS (`cogs*` detail types), gross profit, expenses, net income |
| `pl-compare` | `/books/profit-loss-compare` | Previous period (whole months: the same number of months before) or the same period last year |
| `pl-by-class` / `-location` / `-job` | `/books/profit-loss-by-class` ... | Class = the book (project); location = the line's, else its job's; "No ..." column last |
| `balance-sheet` | `/books/balance-sheet` | Retained earnings = net income before the fiscal year start (Settings); must balance on either basis |
| `cash-flow` | `/books/cash-flow` | Indirect; cash = Checking/Savings (`is_bank` assets); ties to the bank movement |
| `ar-aging` / `ap-aging` | `/books/ar-aging` ... | Read from the ledger, so they tie to the A/R and A/P accounts and to Accounts Receivable / Payable (open items); always accrual; buckets 0-30/31-60/61-90/90+ (Accounts Receivable uses Current/1-30/...) |
| `sales-by-customer`, `expenses-by-vendor`, `expenses-by-account` | same slugs | Tie to the P&L totals |
Basis: a page opens on the book's Accounting basis (Books › Settings, Cash unless changed); `?basis=cash|accrual` wins. Accounts Receivable and Payable are accrual-only lines, so a cash Balance Sheet shows them at 0 and says why.
Every page: date range or as-of, the basis switch, `?format=csv&table=0`, `?format=print`. Amounts and percentages need money.view; every page needs books.view.
Management pack: `/books/reports/pack/<project id>.pdf?from=&to=&basis=` (books.view + money.view; cover, P&L, Balance Sheet, Cash Flow, A/R and A/P agings). No budget vs actual until budgets exist (PR 7). Report-builder record types for the ledger ship separately.

## Bank (Books PR 4)
Books › Bank (`/books/bank`): one bank account per `is_bank` ledger account (checking, savings, card, cash). The spec paths `/books/bank/:id` (the account's ledger register), `/books/bank/:id/import|review|reconcile`, `/books/bank/rules` and `/books/deposits` redirect.
| Page | What it does | Posts? |
|---|---|---|
| Import (`/books/bank-import`) | Paste or choose a CSV / OFX statement (read in the browser, up to 700 KB), map the columns, Preview (reads only), Import. Each line lands once: FITID, else date + amount + payee + nth identical line. The same file twice is refused. | Never (one exception: a rule with Auto-add) |
| Review (`/books/bank-review`) | Every New line: Match (an open ledger line on this account within 5 days; undeposited payments that add up to it; an unpaid bill or company expense for exactly the amount; a transfer with another bank account's line), Add (a category: money in = Dr bank Cr account, money out = Dr account Cr bank), Exclude. Undo returns a line to New and reverses what the click created. | Match a deposit / bill / expense / transfer, and Add, post one balanced `[both]` entry through the ledger (`source_kind bank` or `transfer`, `deposit`, `bill_payment`, `expense`). Match of an existing entry and Exclude post nothing. |
| Rules (`/books/bank-rules`) | Text contains + direction + amount range + bank, first match by priority; a 90-day dry run. Auto-add (owner only) adds a matching line at import; a line the ledger refuses stays New. | Only with Auto-add |
| Reconcile (`/books/bank-reconcile`) | Statement ending date and balance; tick the lines that cleared; `difference = ending − (opening + cleared)`; Finish (owner) at exactly 0.00, or with a logged adjustment (one manual entry against Uncategorized Income/Expense, dated on the statement end). A finished statement locks its lines: the entries cannot be reversed and the bank lines cannot be undone until the statement is undone (newest first). | The adjustment only |
Permissions: every bank page needs books.view and money.view; books.edit for accounts, import, review actions, rules, ticks; books.close for Finish, Undo a statement, the adjustment, Auto-add, and posting into a closed period. Audit Log "Books": `books.bank.*`, `books.reconcile.*`, `books.reconciled`.
Home tile "Bank lines to review" = the New lines of every bank account of the book.

## Payables (Books PR 5)
Accounts Payable (`/books/payables`, also `/books/bills`) is the bills list: job bills (`field_ap`) and company expenses (`field_company_expenses`) with vendor, invoice and due dates, approval, aging. Nothing is paid online: Mark paid records a payment made elsewhere and names the bank or card it came from.

| What | Rule |
|---|---|
| Vendor | Every bill names one (`vendor_id`), found or created from the supplier text ignoring case. Migration 226 back-filled one vendor per distinct supplier. Vendors › one vendor: terms, default expense account, insurance certificate and license expiry (flagged 30 days ahead), open and paid this year. 1099 fields arrive with PR 6. |
| Due date | Typed, else invoice date + the vendor's terms (default 30 days). Bills entered before PR 5 keep no due date and age from their invoice date. |
| Posting | Job bill: [accrual] Dr expense, Cr A/P; paid: [accrual] Dr A/P, [cash] Dr expense, [both] Cr bank. Company expense paid on or before its invoice date: one [both] entry. Paid later: the bill entry plus `expense_payment` on the paid date. Vendor credit (company expenses only): the mirror; Mark refunded puts the money in the bank. |
| Approval | Books Settings › Bill approval (owner): off by default; on = bills entered in the app or chat at or above the minimum wait for N approvals (a user group, else books.close holders). A waiting or rejected bill cannot be marked paid anywhere (job page, Accounts Payable, Bill page, line edit, bank match). Workflows can listen to `bill_created` and `bill_due` (job bills past due, once a day). |
| Receipts | Tag a Camera photo Receipt and press Check Camera, or add a file from Documents. Read with AI (photos only, thumbnail, metered; without a key it says so and saves nothing) fills the card; Confirm creates exactly one bill (job bill or company expense), linked both ways, paid on the receipt date unless "Not paid yet". |
| Reports | The report builder has two record types: Bills (job A/P: vendor, due date, approval, aging; an assigned-only login sees its jobs' bills) and Vendors. |

Permissions: books.view + money.view for bills and receipts; vendors show amounts only with money.view. money.edit: Add bill, Mark paid / refunded, change a bill's due date or account, Confirm a receipt. books.edit: vendors, approve / reject, the receipt inbox. books.close: the approval rule, reopen a rejected bill. An assigned-only role sees bills and receipts of its jobs only and no company expenses. Audit Log "Books": `books.vendor.*`, `books.bill.*`, `books.receipt.*`, `books.settings.approval`.

## Mileage and 1099 (Books PR 6a)
| What | Rule |
|---|---|
| Mileage | Books › Mileage is the log; Log a trip (`/books/mileage/new`) is the phone form. Deduction = miles × the IRS business rate in force on the trip date, inside its own year (2026: 72.5¢ to June 30, IR-2025-128; 76¢ from July 1, Announcement 2026-11, both seeded with their irs.gov pages by migration 230). No rate on file for a year = business trips refused until an owner (books.close) adds the published rate with its irs.gov page; adding one re-rates the trips it covers. Personal trips are logged with no deduction. |
| 1099 | Vendor › 1099: Track for 1099, tax ID last 4 digits only (a full SSN or EIN is refused), W-9 picked from Documents (missing = a flag). Books › 1099 Summary: bill payments from a bank or cash account in the year per tracked vendor, card payments shown apart and not counted, against the threshold ($600 through 2025, $2,000 for 2026, irs.gov). CSV: owner (books.close). Nothing is filed or sent. |
| Reports | The report builder gains Mileage trips (miles, rate, deduction, driver; an assigned-only login sees only its own trips) and, on Vendors, 1099 and W-9 on file (never the tax ID). |

Permissions: books.view for the pages, money.view for amounts (the 1099 page needs it). books.edit: trips, vendor 1099 fields. books.close: IRS rates, the 1099 CSV. An assigned-only role logs and sees only its own trips and cannot open the 1099 page. Audit Log "Books": `books.mileage.*`.

## Budgets, cash forecast, recurring entries (Books PR 7a)
| What | Rule |
|---|---|
| Budgets | Books › Planning › Budgets (`/books/budgets/<year>`): one row per income and expense account, one column per month of the fiscal year (Books Settings sets the first month), for the whole book or one job. Type it, paste rows from a spreadsheet (account number first, twelve months), or copy last year's budget or actuals (never over a row typed this year). Twelve zeros clear a row. |
| Budget vs Actual | Report key `budget-vs-actual`: budget for every whole month the range touches, actual from the ledger for the exact range, over (under) and % of budget, cash or accrual, the whole book or one job. The management pack adds the page when the period has a budget. |
| Cash forecast | `/books/forecast`: cash today (bank, savings, cash accounts and undeposited funds; cards left out) plus open receivables on their due date + days late × the share expected (default 7 days, 90%), minus open bills and unpaid expenses on their due date (or early), entries already dated ahead, and recurring entries. 13 weeks (up to 52) and 12 months; every cell lists its sources. Sales tax is not forecast. |
| Recurring entries | `/books/recurring`: bills (on a job, or a company bill), expenses (paid from a bank or card) and journal entries. Scheduled ones post on their dates through the worker (one run a day); a date in a closed period is not posted, keeps its reason and waits for Skip or a reopened period. Reminders show as Due and post only when someone presses Create now. Unscheduled ones post only on Create now. Editing or resuming never posts dates that already passed. Recurring invoices stay on Maintenance Plans. |

Permissions: books.view + money.view for every Planning page; books.edit to change budgets, assumptions and recurring entries. An assigned-only role cannot open Budgets, the forecast or Recurring. Audit Log "Books": `books.budget.*`, `books.forecast.assumptions`, `books.recurring.*`.
