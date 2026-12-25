#!/usr/bin/env python3
"""Rebuild the Play & Learn workbooks with no data source or network access.

Python 3.10+, reportlab==4.4.9 and Noto Sans / Noto Serif Regular and Bold
(TrueType, Debian fonts-noto-core). Set NOTO_DIR for other font locations.
Run python3 scripts/learn-workbooks.py [--output PATH].
Use an installed pypdf for the optional --verify structural and content checks.
"""
from argparse import ArgumentParser
from decimal import Decimal as D, ROUND_CEILING, ROUND_HALF_UP
from pathlib import Path
import os
from reportlab.lib.colors import HexColor, white
from reportlab.lib.pagesizes import A4, letter
from reportlab.pdfbase import pdfmetrics as pm
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas

BOOKS = {
    "runway": dict(
        title="Household Runway", topic="Personal finance", colors=("15574D","DDEEE5","CB7543"),
        tagline="How much of the month can recurring income cover?",
        opener="A regular deposit can look reassuring until repairs, fees and taxes come due. Work out what you can actually spend, then test your reserve against a bad month.",
        prompt="What expense would you most like recurring income to cover?",
        case="One household, two deposits",
        story="Sam and Lee want to know how dependent they are on wages. They put aside tax and repair money before counting the rest of each deposit. All income figures below are monthly.",
        facts=[
            ("Essentials","$3,120 per month, including annual bills spread over 12 months"),
            ("License income","$900 received, $120 fees, $180 tax set-aside, $100 upkeep"),
            ("Room rental","$1,300 received, $460 costs, $200 tax set-aside, $140 repairs"),
            ("Liquid savings","$13,200, of which $3,000 is already promised for a repair"),
            ("Reserve target","Six months of full essentials, independent of future income"),
            ("New savings","$355 per month from wages after paying the household bills"),
        ],
        asks=[
            "What is the spendable amount from each source? What is the combined total?",
            "What share of essentials is covered? How much must wages cover each month?",
            "How long would free savings last without wages? Then remove the rental net income.",
            "What is the reserve shortfall? How long would it take to fill at the stated pace?",
        ],
        sheet="What reaches your pocket?",
        intro="Use the same month for every source. For irregular payments, start with a conservative monthly average. Record one source per column and show expenses as positive amounts.",
        cols=("Source A","Source B"),
        rows=[
            ("Source or short label","Keep account details private."),
            ("Gross receipts","Cash received before deductions."),
            ("Operating costs","Fees, insurance, supplies and administration."),
            ("Tax set-aside","Use a personal estimate from a qualified adviser."),
            ("Upkeep and interruptions","Provision for repairs, vacancies or refunds."),
            ("Other commitments","Debt service or costs omitted above."),
            ("Spendable income","Receipts less all four deductions. Keep losses."),
            ("Lower-income scenario","Estimate a weak month, including ongoing costs."),
            ("Hours required","Include unpaid administration and maintenance."),
        ],
        takeaway="Which costs are estimates, and how will you verify them?",
        plan="Put your reserve to work",
        plan_intro="Separate available cash from money you already owe. Use the same essential spending figure in both scenarios. Treat wages as zero for this stress test.",
        checks=[
            "Include food, housing, insurance, transport and required debt payments.",
            "Spread predictable annual costs over 12 months. Remove any double counts.",
            "Exclude earmarked funds, unused credit and assets you cannot access promptly.",
            "Choose a reserve target that suits the stability of your income and obligations.",
        ],
        lines=[
            ("Monthly essentials","One month of necessary household spending"),
            ("Spendable monthly income","Sum of the two sources on page 3"),
            ("Monthly gap","Essentials minus spendable income, floored at zero"),
            ("Free reserve","Liquid savings minus earmarked cash"),
            ("Months of cover","Free reserve divided by a positive monthly gap"),
            ("Stress case","Recalculate months using the lower-income amounts"),
        ],
        caution="If the gap is zero, enter “covered” and test a loss of income. A surplus in one month does not establish lasting independence.",
        log="Choose a target you can verify, such as a smaller monthly gap or a larger cash buffer. Reconcile actual deposits and bills at each review.",
        logcols=("Income after costs","Reserve balance","Next adjustment"),
        decision="Which expense, reserve or income assumption will you change first?",
        answers=[
            ("Spendable income","$900 - $120 - $180 - $100 = $500.  $1,300 - $460 - $200 - $140 = $500.",
             "Together the two deposits provide $1,000 per month after provisions. The household cannot spend the $2,200 gross amount."),
            ("Coverage and gap","$1,000 / $3,120 = 32.05%.  $3,120 - $1,000 = $2,120.",
             "Wages or other cash must cover the remaining $2,120. Neither emergency savings nor a credit line counts as recurring income."),
            ("A month without wages","$13,200 - $3,000 = $10,200.  $10,200 / $2,120 = 4.81 months.",
             "If the rental contributes zero after costs, the gap rises to $2,620. Cash lasts about 3.89 months. A rental loss would shorten that period further."),
            ("Building the reserve","6 x $3,120 = $18,720.  $18,720 - $10,200 = $8,520.  $8,520 / $355 = 24.",
             "It would take 24 months at that steady pace, assuming no withdrawals, interest or changes in expenses. The six-month target is this household’s choice."),
        ],
        closing="Revisit the model after a move, rent change or tax change. This exercise estimates cash needs and does not predict investment returns.",
    ),
    "roof": dict(
        title="The Roofing Bid", topic="Roofing operations", colors=("824127","F6E6D9","33827A"),
        tagline="Protect margin from the first estimate to the final payment.",
        opener="A full calendar can hide an underpriced job. Start with a qualified scope, price the materials you actually need to buy and follow written changes all the way to collection.",
        prompt="Which cost, handoff or collection delay most often surprises your team?",
        case="A replacement with a change",
        story="A contractor receives a qualified measurement and a documented allowance for waste. The supplier sells only whole packages. One package covers one roofing square in this example.",
        facts=[
            ("Measured scope","23.5 roofing squares before a job-specific 12% waste allowance"),
            ("Supplier quote","$130 per package, delivered. No partial packages available."),
            ("Field costs","$2,400 loaded labor, $820 removal, $390 permits, $480 equipment"),
            ("Pricing policy","Add $400 direct contingency. Target 25% gross margin on sales."),
            ("Signed amounts","$10,800 original contract, $900 approved change costing $600"),
            ("Payments received","$2,700 and $6,000 cleared. Ignore sales tax for this exercise."),
        ],
        asks=[
            "How many packages must be bought? What is the delivered material cost?",
            "What is the planned direct cost, including contingency? Find the minimum bid.",
            "Does the original contract meet target? What is the revised gross margin?",
            "After the approved change and cleared payments, what remains to collect?",
        ],
        sheet="Build the price from cost",
        intro="Use a qualified measurement and a current supplier quote. Keep comparable work in one unit. Price each additional material separately before adding it to direct cost.",
        cols=("Estimate","Revised"),
        rows=[
            ("Measured squares","One roofing square covers 100 square feet."),
            ("Waste allowance (%)","Use the allowance approved for this scope."),
            ("Packages needed","Squares x (1 + waste rate) / coverage. Round up."),
            ("Delivered materials","Packages x delivered price plus other materials."),
            ("Direct labor","Hours x loaded rate, plus subcontract work."),
            ("Other job costs","Permits, equipment, removal and contingency."),
            ("Total direct cost","Materials + labor + other job costs."),
            ("Target gross margin (%)","Use a percentage below 100%."),
            ("Minimum selling price","Cost / (1 - margin rate). Round up to the cent."),
        ],
        takeaway="Which assumptions require a signed clarification or a fresh supplier quote?",
        plan="From approval to collection",
        plan_intro="Review the file with the people authorized to make these decisions. If a prerequisite is missing, pause the job and record who can clear it.",
        checks=[
            "Confirm qualified measurements, scope, exclusions, access and permit duties.",
            "Have qualified personnel approve the site safety plan and required protections.",
            "Confirm insurance, license status, signed terms and lawful payment milestones.",
            "File written changes, completion evidence, acceptance and warranty handoff.",
        ],
        lines=[
            ("Original contract","Base price before separately collected tax"),
            ("Approved changes","Add signed increases and subtract credits"),
            ("Revised job price","Contract plus the net approved changes"),
            ("Updated direct cost","Use actual costs as invoices arrive"),
            ("Gross margin (%)","(Price - direct cost) / price x 100"),
            ("Balance due","Revised price minus cleared payments"),
        ],
        caution="Track taxes, retainage, disputed amounts and due dates separately. Confirm local notice requirements with a qualified professional.",
        log="Record the estimate, change approvals, closeout and follow-up. Keep job files in your secure system and use short references here.",
        logcols=("Stage or document","Open amount","Owner and next action"),
        decision="What must be confirmed before you commit the crew or close the invoice?",
        answers=[
            ("Material order","23.5 x 1.12 = 26.32 squares.  27 packages x $130 = $3,510.",
             "Round up after applying the job-specific allowance. Product coverage and ordering increments vary. The example does not prescribe a waste rate."),
            ("Price floor","$3,510 + $2,400 + $820 + $390 + $480 + $400 = $8,000.",
             "Divide $8,000 by 0.75 for a minimum price of $10,666.67. Adding 25% to cost would give $10,000 and only a 20% margin on sales."),
            ("Margin after the change","$2,800 / $10,800 = 25.93%.  $3,100 / $11,700 = 26.50%.",
             "The original price clears the target. The approved change adds $300 in gross profit. Revised direct cost is $8,600. Overhead still comes out of gross profit."),
            ("Collection","$10,800 + $900 - $2,700 - $6,000 = $3,000 outstanding.",
             "The revised contract totals $11,700. Cleared payments total $8,700. Confirm acceptance, invoice terms and the due date before following up."),
        ],
        closing="This is an estimating and administration exercise. Only qualified personnel should assess the site, determine safe work methods and authorize field activity.",
    ),
    "studio": dict(
        title="From Solo to Sale", topic="Business growth", colors=("373F7E","E7E8F8","C47634"),
        tagline="Test your first hire and build a business someone else can run.",
        opener="An owner can be both the best salesperson and the biggest bottleneck. Test a staffing decision with conservative numbers, then document what a team or buyer needs to take over.",
        prompt="Which recurring task still depends on you alone?",
        case="Can a service studio hire?",
        story="A small service studio is turning away paid work. Its owner wants to add a first employee and eventually hand day-to-day management to a team lead. Use one month for the hiring test.",
        facts=[
            ("Demand","36 paid jobs available. The owner can deliver 26 each month."),
            ("New capacity","One employee can deliver 12 more jobs after training."),
            ("Per job","$580 price less $220 variable costs, excluding the new salary"),
            ("Hiring costs","$3,120 loaded payroll plus $300 monthly supervision, $1,200 setup"),
            ("Cash policy","$9,800 free cash. Keep setup plus three months of new fixed costs."),
            ("Transfer review","$68,000 of $200,000 annual sales from one client. 4 of 7 tasks delegated."),
        ],
        asks=[
            "How many extra jobs are realistic? How much contribution does each job add?",
            "How many extra jobs cover the hire? Compare ten jobs with eight jobs.",
            "How much cash does the hiring policy call for? Is a commitment justified today?",
            "What share of sales comes from the largest client? How many tasks still need a lead?",
        ],
        sheet="The first employee test",
        intro="Model a normal month after training and a slower one. Count only work you could sell and deliver. Keep the new salary out of per-job costs if it is included in payroll.",
        cols=("Expected","Slower month"),
        rows=[
            ("Unserved paid demand","Additional jobs customers are likely to buy."),
            ("New monthly capacity","Extra jobs after training and supervision."),
            ("Sellable extra jobs","Use the smaller of the two figures above."),
            ("Average price per job","Exclude taxes collected for others."),
            ("Variable cost per job","Materials, travel and other incremental costs."),
            ("Contribution per job","Average price minus variable cost."),
            ("New fixed costs","Loaded pay, oversight, software and insurance."),
            ("Break-even jobs","Fixed costs / positive contribution. Round up."),
            ("Monthly change","Extra jobs x contribution minus new fixed costs."),
        ],
        takeaway="What assurance of demand and cash would make you comfortable hiring?",
        plan="A business that can transfer",
        plan_intro="Move from a founder’s routine to a documented operating record. Check each item only when another person has tested it or reviewed the evidence.",
        checks=[
            "Solo. Reconcile cash, separate owner expenses and document a repeatable offer.",
            "First hire. Verify payroll, legal requirements, onboarding and limited access.",
            "Team. Assign a lead and backup. Test a week of work without founder intervention.",
            "Scale. Reconcile monthly records and compare margins by team or location.",
        ],
        lines=[
            ("Cash buffer","Setup + months of new fixed costs - free cash"),
            ("Client concentration","Largest client’s annual sales / total annual sales"),
            ("Owner dependence","Critical tasks with no tested backup"),
            ("Sale preparation","Adviser, access rules and outstanding diligence"),
            ("Offer comparison","Cash at close separate from contingent amounts"),
            ("Closing and handover","Verify funds, transfer authority and set follow-up"),
        ],
        caution="Keep identifying details and terms in an access-controlled file. Have legal, tax and financial advisers review documents and proceeds.",
        log="Choose one stage to advance. Track a small test, such as a backup running a complete service cycle. Record observed results before adding responsibility.",
        logcols=("Stage or task","Evidence checked","New owner and deadline"),
        decision="What proof would let you hire, delegate or move a sale discussion forward?",
        answers=[
            ("Capacity and demand","36 - 26 = 10 unsatisfied jobs.  $580 - $220 = $360 contribution per job.",
             "Capacity would rise by 12 jobs, but demand supports only 10 more in this case. Do not budget for the two unfilled slots."),
            ("Monthly impact","$3,120 + $300 = $3,420.  $3,420 / $360 = 9.5, so plan for 10 jobs.",
             "Ten extra jobs leave $180 before setup and taxes. Eight extra jobs yield $2,880 of contribution and a $540 monthly loss. The margin for error is thin."),
            ("Cash before hiring","$1,200 + (3 x $3,420) = $11,460.  $11,460 - $9,800 = $1,660.",
             "The cash policy is short by $1,660. Delay a commitment under this policy. Test paid demand and the cost of the training period before reassessing."),
            ("A buyer’s questions","$68,000 / $200,000 = 34%.  7 - 4 = 3 tasks still need handoff.",
             "Review the largest contract’s transfer terms with counsel. Give the three remaining tasks named leads, documented procedures and backup tests."),
        ],
        closing="A staffing scenario does not establish business value. Test actual cash flow and have advisers assess contracts, liabilities and any proposed transfer.",
    ),
    "realty": dict(
        title="Market Turnover", topic="Residential brokerage", colors=("3F5269","E1ECF1","C66C50"),
        tagline="Compare sales activity and measure your brokerage’s reach.",
        opener="A larger market may have more sales and a lower turnover rate. Compare like periods, keep the denominators straight and check what your data license permits before sharing results.",
        prompt="Which market question will a consistent turnover measure help you answer?",
        case="Two markets, one period",
        story="A brokerage compares two fictional service areas over the same twelve complete months. Use the same property type in both. Sales are distinct closed transactions after duplicate removal.",
        facts=[
            ("Oak Bay","2,400 homes and 96 closed sales in the current period"),
            ("Pine Terrace","3,600 homes and 126 closed sales in the current period"),
            ("Oak Bay prior year","2,400 homes and 84 sales in the previous twelve months"),
            ("Oak Bay brokerage","14 listing sides and 10 buyer sides, including 2 sales with both sides"),
            ("Counting rule","Each transaction has two sides. Each unique sale counts only once."),
            ("Public workshop","$360 approved outreach cost and 4 attended consultations"),
        ],
        asks=[
            "Which area has more sales? Which has a higher sales turnover rate?",
            "How did Oak Bay turnover change from the prior period in percentage points?",
            "What is the brokerage’s share of Oak Bay transactions? What is its share of sides?",
            "What did each attended consultation cost? Can you infer profit from that number?",
        ],
        sheet="Compare like with like",
        intro="Use two areas for one period, or one area over two equal periods. Match property type, geography and closing status. Leave unknown figures blank until the source is complete.",
        cols=("Market A","Market B"),
        rows=[
            ("Service area","Use a neutral geographic label."),
            ("Start and end dates","Use equal numbers of complete months."),
            ("Eligible housing stock","Record the source date in your notes."),
            ("Distinct closed sales","Deduplicate transactions within the period."),
            ("Turnover (%)","Closed sales / eligible homes x 100."),
            ("Office listing sides","Include only verified attribution."),
            ("Office buyer sides","Use the same office definition."),
            ("Sales with both sides","Overlap is included in each side total."),
            ("Unique sales represented","Listing sides + buyer sides - overlap."),
        ],
        takeaway="Which data source, reporting period and exclusions support your comparison?",
        plan="Review the outreach plan",
        plan_intro="Confirm permitted uses with your broker before preparing a report. Work with aggregate counts and offer the same information and service to all eligible participants.",
        checks=[
            "Confirm licensing, source attribution, retention rules and publication rights.",
            "Keep personal details, property addresses and raw listing records out of this file.",
            "Review fair housing rules. Avoid steering, protected traits and proxy targeting.",
            "Use accessible, inclusive outreach and obtain consent for follow-up.",
        ],
        lines=[
            ("Transaction share","Unique sales represented / all closed sales x 100"),
            ("Side share","Office sides / all market sides x 100"),
            ("Turnover change","Current rate less prior rate in percentage points"),
            ("Workshop spend","Include approved promotion and venue costs"),
            ("Consultations held","Count attended appointments once"),
            ("Cost per consultation","Spend / appointments held, if above zero"),
        ],
        caution="Record “unknown” for missing counts or a zero denominator. A market’s activity alone cannot establish demand for your services.",
        log="Plan a broker-reviewed educational event or market report. Follow authorized aggregate measures and review what prospective customers actually asked for.",
        logcols=("Reporting period","Verified measure","Approval or next action"),
        decision="What can you responsibly report, and what still needs a source or approval?",
        answers=[
            ("Sales versus turnover","Oak Bay 96 / 2,400 = 4.00%.  Pine Terrace 126 / 3,600 = 3.50%.",
             "Pine Terrace has 30 more transactions. Oak Bay has the higher turnover. This rate counts events relative to housing stock, even if a home sells twice."),
            ("Change over time","84 / 2,400 = 3.50%.  4.00% - 3.50% = 0.50 percentage points.",
             "This is a relative increase of about 14.29% from the prior rate. Label the two measures carefully when preparing a comparison."),
            ("Two kinds of share","(14 + 10 - 2) / 96 = 22.92%.  (14 + 10) / (2 x 96) = 12.50%.",
             "The office participated in 22 unique transactions and held 24 of 192 sides. Count both sides only where attribution is documented and permitted."),
            ("Workshop cost","$360 / 4 = $90 per attended consultation.",
             "Profit is unknown. An appointment is not a closing. Track attributable closed business and retained revenue less costs before evaluating the event."),
        ],
        closing="These fictional areas and counts carry no listing rights or local market claims. Seek broker and legal review of applicable data and fair housing rules.",
    ),
    "shop": dict(
        title="The Workbook Shop", topic="Digital products", colors=("873E54","F6E4E8","347E75"),
        tagline="Price a digital download and test an Etsy listing.",
        opener="A higher conversion rate can still leave you with less money. Compare two listing tests after fees, support time and promotion, then decide whether a change is worth keeping.",
        prompt="What specific task should a buyer be able to finish using your workbook?",
        case="A listing earns its keep",
        story="A seller offers an original digital planner for $14. Two successive test periods use the same price and audience but different previews and promotion costs. The fee model is fictional.",
        facts=[
            ("Setup","$132 for writing, testing and design time, paid once"),
            ("Model fees","8% of the item price plus $0.50 per order, for practice only"),
            ("Other costs","$1.38 per order for support, delivery and a refund allowance"),
            ("Period A","600 visits, 18 paid orders and $36 promotion"),
            ("Period B","600 visits, 24 paid orders and $72 promotion"),
            ("Stress test","Period B alone needs another $1 per order for support."),
        ],
        asks=[
            "How much does one order contribute before promotion? How many cover setup?",
            "Compare the two conversion rates. What is the difference in percentage points?",
            "What remains after promotion in each period and after setup across both?",
            "With the extra support cost, how much of Period B’s advantage remains?",
        ],
        sheet="Count the cost of a sale",
        intro="Compare a current and proposed offer. Copy actual charges from your own seller records. Apply each fee to its correct base and include refunds and support time only once.",
        cols=("Current","Proposed"),
        rows=[
            ("Selling price","Use the amount after seller-funded discounts."),
            ("Percentage charges","Enter the total in dollars for this order."),
            ("Fixed charges","Include listing or renewal costs where applicable."),
            ("Other variable costs","Support time, delivery and expected refunds."),
            ("Contribution per order","Price minus the three cost lines above."),
            ("One-time setup","Value your production and testing hours."),
            ("Planned promotion","Use a fixed budget for this comparison."),
            ("Break-even orders","(Setup + promotion) / positive contribution. Round up."),
            ("Contribution at goal","Orders x contribution - promotion - setup."),
        ],
        takeaway="Which charge varies by country, payment method or advertising source?",
        plan="Check the listing and test",
        plan_intro="Choose one change and decide how long to observe it. Keep the audience, price and traffic source comparable. Save your baseline before you edit the listing.",
        checks=[
            "Confirm rights to all art, fonts and text. Check current seller and fee policies.",
            "Say “digital download” and list the page count, sizes, file types and tools needed.",
            "Test printing, filling and saving a copy. Check the instructions on another device.",
            "Use accurate previews, plain-language descriptions and clear support terms.",
        ],
        lines=[
            ("One change","For example, show a sample worksheet first"),
            ("Visits and orders","Use one time window for both counts"),
            ("Conversion rate","Paid orders / visits x 100"),
            ("Promotion spend","Exclude costs already included per order"),
            ("Net contribution","Orders x unit contribution - promotion"),
            ("Value per visit","Net contribution / visits"),
        ],
        caution="If contribution is zero or negative, more orders cannot recover setup under that model. Recheck price and costs before buying traffic.",
        log="Use each row for a comparable period. Record unusual events such as a promotion or a spike in support. Avoid treating one small test as a lasting trend.",
        logcols=("Visits and orders","After promotion","Change or observation"),
        decision="What single change will you keep, reverse or test again at the same spend?",
        answers=[
            ("Unit contribution","$14 x 8% = $1.12.  $14 - $1.12 - $0.50 - $1.38 = $11.",
             "At $11 per order it takes 12 orders to cover the $132 setup cost before promotion. Replace the fictional fees with your own costs."),
            ("Conversion","18 / 600 = 3.00%.  24 / 600 = 4.00%.  The lift is 1 percentage point.",
             "Period B brings six more orders from the same number of visits. The change in promotion means you cannot isolate the effect of the new preview."),
            ("After promotion and setup","A yields 18 x $11 - $36 = $162.  B yields 24 x $11 - $72 = $192.",
             "The periods contribute $0.27 and $0.32 per visit. Together they leave $162 + $192 - $132 = $222 before other overhead and taxes."),
            ("A more expensive support promise","24 x ($11 - $1) - $72 = $168.  $168 - $162 = $6.",
             "The original $30 advantage shrinks to $6. Repeat with matched promotion spend and track support minutes before expanding the offer."),
        ],
        closing="This independent exercise uses illustrative charges. Verify current costs in your own Etsy account. No affiliation, sales promise or earnings guarantee is implied.",
    ),
    "agency": dict(
        title="From Search to Sale", topic="Local search", colors=("185777","DFEFF6","DB8442"),
        tagline="Did the first local service page pay for itself?",
        opener="A first step in local search engine optimization (SEO) is to explain what you do and where. Follow visitors from a local page to paid jobs. Check whether the work covered the cost of the page.",
        prompt="What job should a local customer be able to request on your first page?",
        case="The first month online",
        story="A new gutter cleaning company has no website. It launches one page about service in its town. Follow the first month’s unpaid search visits through final settlement. Count only customers whose first recorded visit came from that page via unpaid search.",
        facts=[
            ("Launch cost","$950 to build the page plus $130 for the first month of upkeep"),
            ("Search activity","600 visits led to 27 calls and 13 forms from that group."),
            ("Lead review","Remove 6 repeat contacts, then 4 outside the service area."),
            ("Sales records","Nine qualified leads booked. One canceled. The other eight paid."),
            ("Job economics","Each collected job brought in $480 and cost $312 to deliver."),
            ("Second look","Two of the eight customers may have come by referral first."),
        ],
        asks=[
            "How many qualified leads remain? What percentage of search visits produced one?",
            "What share of qualified leads booked? What was the delivery margin on paid jobs?",
            "How many paid jobs cover the first month’s site costs? What remains after eight?",
            "If referrals get credit for two jobs instead, how does the page perform?",
        ],
        sheet="Follow the customer",
        intro="Compare two sets of search visits over equal periods. Give both time to turn into paid work. Use one source rule and count each inquiry once, even if the customer calls and submits a form.",
        cols=("Period A","Period B"),
        rows=[
            ("Unpaid search visits","Use visits to the service page, excluding paid ads."),
            ("Calls and forms","Include only those linked to the chosen visits."),
            ("Qualified leads","Subtract repeats and requests you cannot serve."),
            ("Visit-to-lead rate","Qualified leads / visits x 100."),
            ("Jobs booked","Count one first booking per qualified lead."),
            ("Booking rate","Jobs booked / qualified leads x 100."),
            ("Paid jobs","Exclude cancellations and unpaid invoices."),
            ("Collected revenue","Sum settled receipts for the paid jobs."),
            ("Delivery contribution","Receipts less variable job costs."),
        ],
        takeaway="Which booking has an uncertain source, and how will you verify it?",
        plan="Build a measurable page",
        plan_intro="Start with one service you can deliver in one area. Connect the page to a working request form or phone line. State what happens next and test the route from a phone before inviting customers.",
        checks=[
            "Describe a real service, service area, customer need and next step in plain language.",
            "Use authorized images and genuine examples. Verify business details across listings.",
            "Check phone links, labels, keyboard access, form delivery and search visibility.",
            "Confirm consent and privacy requirements. Match leads to receipts using internal IDs.",
        ],
        lines=[
            ("Search phrase and service","Use the customer’s words and a place you serve"),
            ("Evidence of demand","Record the source and date of a recurring question"),
            ("Setup and upkeep","Include labor and tools for this period, once each"),
            ("Contribution per paid job","Delivery contribution / paid jobs"),
            ("Break-even jobs","Site costs / positive unit contribution, rounded up"),
            ("Net after site costs","Total delivery contribution minus site costs"),
        ],
        caution="Source credit depends on the rule you choose. It cannot prove the page caused each sale. Mark any rate with a zero denominator as unavailable.",
        log="Record a baseline and change one element at a time. Keep traffic sources comparable. Wait for open jobs to settle and flag any missing source records before deciding whether to expand.",
        logcols=("Qualified leads","Paid jobs","Net after site costs"),
        decision="What will you test next, and how many additional paid jobs would cover it?",
        answers=[
            ("Qualified inquiries","27 + 13 - 6 - 4 = 30 leads.  30 / 600 x 100 = 5.00%.",
             "The 40 contact events include repeat inquiries and requests outside the area. Thirty qualified prospects remain after both checks."),
            ("Bookings and delivery margin","9 / 30 = 30.00% booked.  ($480 - $312) / $480 = 35.00% margin.",
             "Eight paid jobs generated $3,840 in receipts. Delivery cost $2,496, leaving $1,344 before the site costs. Each paid job contributes $168."),
            ("First-month break-even","$950 + $130 = $1,080.  $1,080 / $168 = 6.43, so plan for 7 paid jobs.",
             "Eight jobs leave $1,344 - $1,080 = $264 before other overhead and taxes. Charge the setup cost once when evaluating later periods."),
            ("A different source rule","6 x $168 - $1,080 = -$72 credited to the page.",
             "The company still collected the same cash. Giving referrals credit for two jobs moves $336 of contribution out of the search results. Verify the source before investing more."),
        ],
        closing="This fictional case assumes one paid job per customer. Real sales cycles and payment delays vary. Search visibility and customer acquisition are uncertain.",
    ),
    "dispatch": dict(
        title="The Crew Schedule", topic="Field operations", colors=("624932","F6EAD9","C15C36"),
        tagline="Match a week of bookings to people, vehicles and stock.",
        opener="A full calendar can promise more than the crew can deliver. Check who is qualified, when each van is available and what is on the shelf. Then decide whether a rush order earns its fee.",
        prompt="Which job this week depends on a particular skill, vehicle or supply?",
        case="Two vans and one deadline",
        story="Two solo technicians each have a dedicated van and 40 scheduled hours. Eight specialist visits and seven standard visits are requested. Each visit takes four hours on site. A visit cannot be split between technicians. Group the remaining hours into full slots.",
        facts=[
            ("East technician","Qualified for both types. Allow 8 hours for van service and 6 for travel."),
            ("West technician","Standard visits only. Allow 4 hours for training and 6 for travel."),
            ("Stock on hand","31 kits. Reserve 5 for other work and protect a 4-kit minimum."),
            ("Usage and supply","Two kits per visit. Normal lead time is 5 workdays at 4 kits a day."),
            ("Rush option","Four kits arrive before work starts for $25 each plus a $70 rush fee."),
            ("Visit economics","$360 collected, $140 in other variable costs and two $25 kits per visit."),
        ],
        asks=[
            "How many complete visits can each technician fit? How many can be specialist visits?",
            "How many visits fit current stock? How many extra kits do you need? Find the reorder point.",
            "What is the cash cost of the rush order? How much extra contribution can it unlock?",
            "If East loses four more hours, how many visits still fit? Is the rush fee still worth it?",
        ],
        sheet="Count the usable slots",
        intro="Use one column per technician and assigned vehicle. Confirm actual availability by day. Record blocked time once when two events overlap. Count only complete visits that fit the calendar.",
        cols=("Crew A","Crew B"),
        rows=[
            ("Scheduled hours","Start with the approved work schedule."),
            ("Vehicle unavailable","Count booked maintenance and downtime."),
            ("Training and other holds","Include time when required approvals are pending."),
            ("Travel and setup","Use a realistic route and allow for delays."),
            ("Usable hours","Scheduled hours minus the three time deductions."),
            ("Hours on site per visit","Use a common visit length for this comparison."),
            ("Whole visit slots","Usable hours / hours per visit. Round down."),
            ("Specialist slots","Only verified, eligible slots within the total."),
            ("Standard slots remaining","Total slots less specialist visits assigned."),
        ],
        takeaway="Which visit requires a qualified backup or an agreed change of date?",
        plan="Check the stock before booking",
        plan_intro="Use one item and one unit of measure. Deduct protected stock and other commitments. Check the delivery date before counting an incoming order. Repeat for each item the visit requires.",
        checks=[
            "Verify current credentials, task authorization and backup coverage for each visit.",
            "Confirm the assigned vehicle is available and released for service by the right person.",
            "Check that stock is usable and count only receipts available before the job begins.",
            "Obtain approval for extra spend or a revised date before promising a new slot.",
        ],
        lines=[
            ("Available kits","On hand less other reservations and minimum stock"),
            ("Planned kits","Eligible visits x kits per visit"),
            ("Order shortfall","Planned less available, with a minimum of zero"),
            ("Cash required","Order quantity x purchase price plus rush fee"),
            ("Extra contribution","Added visits x contribution per visit less rush fee"),
            ("Reorder point","Daily demand x lead days plus safety stock"),
        ],
        caution="Count kit costs once in job contribution. The purchase also uses cash. Recheck cash timing, delivery windows and required approvals before releasing work.",
        log="Review one route at a time. Log confirmed coverage, stock and actual completions. If a vehicle or person becomes unavailable, pause affected bookings until a qualified lead checks the plan.",
        logcols=("Slots promised","Visits completed","Delay or stock gap"),
        decision="Which visits will you confirm, and what needs to move to another date?",
        answers=[
            ("Capacity by qualification","East has 40 - 8 - 6 = 26 hours.  West has 40 - 4 - 6 = 30 hours.",
             "East fits 6 specialist visits. West fits 7 standard visits. Two spare hours each cannot be combined. Even with enough stock, two specialist requests need another date or qualified coverage."),
            ("The stock limit","31 - 5 - 4 = 22 kits.  22 / 2 = 11 visits.  13 x 2 - 22 = 4 kits short.",
             "Reorder at 5 x 4 + 4 = 24 kits, including the safety stock. With no open orders, the 26 unreserved kits hit that point after one visit. A normal order would arrive next week."),
            ("Rush delivery","4 x $25 + $70 = $170 cash.  Each visit leaves $360 - $140 - $50 = $170.",
             "Two more visits add 2 x $170 - $70 = $270 after the fee. The $100 kit cost is already included in the two visit margins. Subtracting the entire order again would count kits twice."),
            ("Another four-hour delay","East fits 5 visits in 22 hours.  West fits 7.  12 visits use 24 kits.",
             "One extra visit earns $170 - $70 = $100 after the fee. Two new kits remain in stock worth $50 at cost. The order still requires $170 up front. Confirm the visit and the value of the spare kits."),
        ],
        closing="Assume nonoverlapping time blocks, confirmed payments and no overtime. A schedule cannot authorize work or establish safety. Follow actual site and employer requirements.",
    ),
    "districts": dict(
        title="Market Entry", topic="Territory planning", colors=("305A48","E0EFE2","C27A3B"),
        tagline="Which district can support a small expansion?",
        opener="Two neighborhoods show the same share of recorded jobs for your company. One has more unknown providers. Compare rival presence, travel costs and the number of visits needed to make a test worthwhile.",
        prompt="Which two service areas could your existing team reasonably reach?",
        case="A choice between two routes",
        story="A service firm can test one new route. A licensed sample covers one quarter of completed jobs in each area. Some jobs lack a provider name. The sample may miss other jobs. Count each observed job once.",
        facts=[
            ("Harbor","120 observed jobs, 96 with a known provider. Yours 12, top rival 36."),
            ("Orchard","80 observed jobs, 76 with a known provider. Yours 8, top rival 19."),
            ("Pilot cost","Harbor costs $1,450 to open. Orchard costs $1,100. Pick one."),
            ("Per new job","$480 collected less $260 delivery cost before travel"),
            ("Extra travel","$40 per job in Harbor or $70 per job in Orchard"),
            ("Spare capacity","Up to eight additional paid jobs this quarter, with no lost core work"),
        ],
        asks=[
            "What share of all observed jobs is yours? What share has a known provider?",
            "Compare each top rival’s share of known jobs. What if all unknown jobs went to that rival?",
            "What does one new job contribute in each area? How many cover each pilot cost?",
            "Compare eight new jobs in each area. What happens to the better option at seven jobs?",
        ],
        sheet="Measure what you can see",
        intro="Use the same dates, service definition and source in both areas. Count distinct jobs and compare the number you can attribute with the full sample. Leave unknown values visible.",
        cols=("Area A","Area B"),
        rows=[
            ("Area and period","Record a short name and date range."),
            ("Observed jobs","Remove duplicate records before counting."),
            ("Known provider jobs","Require reliable evidence of the provider."),
            ("Missing provider jobs","Observed jobs less known provider jobs."),
            ("Attribution rate","Known provider jobs / observed jobs x 100."),
            ("Your observed jobs","Count only jobs with a verified match."),
            ("Your share of all observations","Your jobs / observed jobs x 100."),
            ("Leading rival’s known jobs","Count verified matches to the same business."),
            ("Rival’s share of known jobs","Rival jobs / known provider jobs x 100."),
        ],
        takeaway="Which missing source or uncertain match could change your recommendation?",
        plan="Set an entry threshold",
        plan_intro="Choose one route to test. Estimate only extra paid work that the current team could deliver. If the test displaces existing jobs, include the contribution those jobs would have earned.",
        checks=[
            "Check permitted use, freshness and geographic coverage of each data source.",
            "Compare like services. Separate completed work from leads, quotes and permits.",
            "Confirm licensing, crew availability, travel time, stock and customer commitments.",
            "Cap spending and set a review date. Agree on the evidence needed to continue.",
        ],
        lines=[
            ("Pilot cost","Include setup, local promotion and fixed travel"),
            ("Contribution per extra job","Receipts less delivery and variable travel"),
            ("Break-even jobs","Pilot cost / positive contribution, rounded up"),
            ("Deliverable jobs","Use the lower of spare capacity and forecast demand"),
            ("Pilot result","Deliverable jobs x contribution minus pilot cost"),
            ("Downside result","Remove one expected job and recalculate"),
        ],
        caution="If contribution is zero or negative, added jobs cannot recover a positive pilot cost. Missing reports can hide demand or competitors. Check the source before expanding.",
        log="Use the log for a limited pilot. Record actual additional jobs, travel and costs. Compare with a similar period on your original route and investigate any decline there.",
        logcols=("Extra jobs","Travel cost","Net after pilot costs"),
        decision="Which route, if any, clears your threshold with room for one fewer job?",
        answers=[
            ("Job share and evidence coverage","12 / 120 = 10.00%.  8 / 80 = 10.00%.  Both observed shares match.",
             "Harbor has provider names for 96 / 120 = 80.00% of jobs. Orchard has 76 / 80 = 95.00%. That leaves 24 unknowns in Harbor and 4 in Orchard."),
            ("Rival concentration","Harbor 36 / 96 = 37.50%.  Orchard 19 / 76 = 25.00% of known jobs.",
             "If every unknown went to the leading rival, its share of all observed jobs would reach 60 / 120 = 50.00% in Harbor or 23 / 80 = 28.75% in Orchard. Neither is a verified market share."),
            ("Break-even visits","Harbor leaves $480 - $260 - $40 = $180.  Orchard leaves $150.",
             "Harbor requires $1,450 / $180 = 8.06, or 9 jobs. Orchard requires $1,100 / $150 = 7.33, or 8 jobs. Only Orchard can recover the pilot cost within the eight spare slots."),
            ("A narrow cushion","At 8 jobs, Harbor loses $10.  Orchard earns 8 x $150 - $1,100 = $100.",
             "At seven jobs Orchard loses $50. Neither area tolerates one fewer job at these costs. Verify demand, lower the pilot cost or wait before committing."),
        ],
        closing="The samples describe observed activity only. Use authorized aggregate evidence and consistent time windows. A missing provider record does not mean an open territory.",
    ),
}

def verify_math():
    def pct(a,b):
        return (100*D(str(a))/D(str(b))).quantize(D('0.01'),rounding=ROUND_HALF_UP)
    # All monetary results in this check are integer cents unless stated.
    net=90000-12000-18000-10000+130000-46000-20000-14000
    reserve=1320000-300000
    assert net==100000 and 312000-net==212000 and pct(net,312000)==D('32.05')
    assert pct(reserve,21200000)==D('4.81') and pct(reserve,26200000)==D('3.89')
    assert (6*312000-reserve)==852000==24*35500
    squares=D('23.5')*D('1.12')
    assert squares==D('26.32') and squares.to_integral_value(rounding=ROUND_CEILING)==27
    direct=27*13000+240000+82000+39000+48000+40000
    assert direct==800000 and (direct*100+74)//75==1066667
    assert pct(1080000-direct,1080000)==D('25.93') and pct(1170000-direct-60000,1170000)==D('26.50')
    assert 1080000+90000-270000-600000==300000
    jobs=min(36-26,12)
    unit=58000-22000
    overhead=312000+30000
    assert jobs==10 and (overhead+unit-1)//unit==10
    assert jobs*unit-overhead==18000 and 8*unit-overhead==-54000
    assert 120000+3*overhead-980000==166000 and pct(68000,200000)==34 and 7-4==3
    assert pct(96,2400)==4 and pct(126,3600)==pct(84,2400)==D('3.5')
    assert pct(12,84)==D('14.29') and pct(22,96)==D('22.92') and pct(24,192)==D('12.5') and 36000//4==9000
    contribution=1400-1400*8//100-50-138
    a=18*contribution-3600
    b=24*contribution-7200
    assert contribution==1100 and 12*contribution==13200
    assert pct(18,600)==3 and pct(24,600)==4 and a==16200 and b==19200
    assert a+b-13200==22200 and b-a-24*100==600

    # Search lead attribution, actual delivery contribution and startup costs.
    leads=27+13-6-4
    paid=9-1
    unit=48000-31200
    setup=95000+13000
    assert leads==30 and pct(leads,600)==5 and pct(9,leads)==30
    assert paid*48000==384000 and paid*31200==249600 and paid*unit==134400
    assert pct(unit,48000)==35 and (setup+unit-1)//unit==7
    assert paid*unit-setup==26400 and (paid-2)*unit-setup==-7200
    # Dispatch constraints and contribution after a rush delivery.
    east,west=40-8-6,40-4-6
    complete=east//4+west//4
    available=31-5-4
    required=complete*2-available
    cost=required*2500+7000
    unit=36000-14000-2*2500
    assert (east//4,west//4,complete,available//2,required)==(6,7,13,11,4)
    assert 31-5-2==5*4+4==24
    assert cost==17000 and (complete-available//2)*unit-7000==27000
    fewer=(east-4)//4+west//4
    assert fewer==12 and (fewer-available//2)*unit-7000==10000
    assert (available+required-fewer*2)*2500==5000
    # Shares in each denominator and added contribution under a capacity limit.
    assert pct(12,120)==pct(8,80)==10 and pct(96,120)==80 and pct(76,80)==95
    assert pct(36,96)==D('37.50') and pct(19,76)==25
    assert pct(36+120-96,120)==50 and pct(19+80-76,80)==D('28.75')
    harbor,orchard=48000-26000-4000,48000-26000-7000
    assert (145000+harbor-1)//harbor==9 and (110000+orchard-1)//orchard==8
    assert 8*harbor-145000==-1000 and 8*orchard-110000==10000 and 7*orchard-110000==-5000


def fonts():
    directory=Path(os.environ.get('NOTO_DIR','/usr/share/fonts/truetype/noto'))
    for label,face in [('Body','Sans-Regular'),('Strong','Sans-Bold'),('Display','Serif-Bold'),('Serif','Serif-Regular')]:
        pm.registerFont(TTFont(label,str(directory/('Noto'+face+'.ttf'))))


INK=HexColor('#192A32')
GREY=HexColor('#41535D')
RULE=HexColor('#A8B5B6')
LABELS=('Start here','Practice case','Worksheet 1','Worksheet 2','Decision log','Answer key')
W=510


def illustration(c, key, accent, pale, warm):
    """Original vector spot art. Use a local 510 by 168 pt drawing area."""
    c.saveState()
    c.setLineJoin(1)
    c.setLineCap(1)
    def draw(poly,fill=None,ink=accent,width=1.65,close=True):
        path=c.beginPath()
        path.moveTo(*poly[0])
        for x,y in poly[1:]:
            path.lineTo(x,y)
        if close:
            path.close()
        c.setLineWidth(width)
        if fill: c.setFillColor(fill)
        if ink: c.setStrokeColor(ink)
        c.drawPath(path,fill=int(bool(fill)),stroke=int(bool(ink)))
    def line(*pts,ink=accent,width=1.5):
        draw(pts,None,ink,width,False)
    def box(x,y,w,h,fill=white,ink=accent,width=1.65):
        draw([(x,y),(x+w,y),(x+w,y+h),(x,y+h)],fill,ink,width)
    def dot(x,y,r,fill,ink=None):
        if fill: c.setFillColor(fill)
        if ink: c.setStrokeColor(ink)
        c.circle(x,y,r,fill=int(bool(fill)),stroke=int(bool(ink)))
    def tree(x,y,h):
        dot(x,y+h*.69,h*.28,accent)
        line((x,y),(x,y+h*.43))
        line((x,y+h*.42),(x,y+h*.84),ink=white,width=1.2)
        line((x,y+h*.6),(x-h*.12,y+h*.71),ink=white,width=1.2)
    def house(x,y,s):
        def p(dx,dy):
            return x+dx*s,y+dy*s
        draw([p(0,0),p(0,37),p(25,60),p(50,37),p(50,0)],white)
        draw([p(50,0),p(50,37),p(103,37),p(103,0)],pale)
        draw([p(25,60),p(80,60),p(107,37),p(50,37)],accent)
        for i in range(5):
            line(p(32+10*i,58),p(53+10*i,39),ink=pale,width=.85)
        line(p(-4,34),p(25,60),p(54,34),width=2.3)
        box(*p(17,0),15*s,24*s,warm)
        for i in (58,81):
            box(*p(i,12),13*s,14*s,white)
            line(p(i,19),p(i+13,19),width=.8)
            line(p(i+6.5,12),p(i+6.5,26),width=.8)
        dot(*p(25,37),4*s,pale,accent)
    box(0,0,W,168,pale,None)
    # Horizontal contours and a common horizon unify the covers.
    for i in range(7):
        line((18,27+i*12),(492,27+i*12),ink=white,width=.75)
    dot(352 if key!='realty' else 298,112,34,warm)
    for x,y in [(76,113),(415,86),(108,139)]:
        line((x-4,y),(x+4,y),width=.9)
        line((x,y-4),(x,y+4),width=.9)
    if key=='runway':
        # A household and three stacks of coins.
        tree(100,28,67)
        house(124,28,1.57)
        for j,n in enumerate((3,6,10)):
            x=298+j*46
            for i in range(n):
                box(x,28+i*7,39,7,white,accent,1.2)
                line((x+8,30+i*7),(x+8,33+i*7),width=.8)
        tree(449,28,47)
    if key=='roof':
        tree(95,28,84)
        house(147,28,1.82)
        tree(386,28,58)
        tree(420,28,86)
        line((140,99),(190,145),(295,145),width=1.1)
        for x,y in [(140,99),(190,145),(295,145)]:
            dot(x,y,2.8,white,accent)
    if key=='realty':
        tree(71,28,60)
        house(87,28,.94)
        tree(203,28,72)
        house(227,28,1.08)
        tree(355,28,46)
        house(373,28,.77)
        line((95,114),(149,114),(194,132),(238,132),width=1.3)
        for x,y in [(95,114),(149,114),(194,132),(238,132)]: dot(x,y,3.5,white,accent)
    if key=='studio':
        # Three growing teams represented by a stepped skyline.
        tree(66,28,60)
        for i,(x,h,n) in enumerate([(93,39,1),(178,71,2),(263,103,3)]):
            box(x,28,76,h,white)
            box(x-3,28+h-5,82,6,accent)
            for k in range(n):
                for u in range(3):
                    box(x+9+21*u,41+k*31,15,13,warm if u==k else pale,accent,1)
        tree(378,28,56)
        tree(417,28,80)
    if key=='shop':
        box(201,44,164,87,white)
        box(208,51,150,73,pale,accent,1.1)
        box(188,36,190,8,white)
        for x in (224,268,312):
            box(x,67,29,42,white)
            box(x+4,86,21,17,warm if x==268 else accent,None)
            line((x+4,80),(x+22,80),width=.8)
            line((x+4,75),(x+16,75),width=.8)
        for j in range(3):
            box(103+j*4,28+j*6,79,7,white)
        box(116,46,65,87,white)
        box(123,73,51,49,accent,None)
        dot(149,97,13,warm)
        line((124,63),(167,63),width=1.1)
        line((124,56),(155,56),width=1.1)
        for x,dx in [(403,-9),(409,3),(415,14)]:
            line((x,32),(x+dx,95),ink=accent,width=4)
        draw([(392,28),(424,28),(429,70),(387,70)],white)
        dot(408,49,7,warm)
    if key=='agency':
        # A trades business page, a local result and a magnifying lens.
        tree(87,28,67)
        tree(116,28,47)
        box(152,40,177,98,white)
        box(158,46,165,86,pale,accent,1)
        box(158,120,165,12,accent,None)
        for x in (166,173,180):
            dot(x,126,1.7,white)
        box(191,123,123,6,white,None)
        box(166,97,149,15,white)
        dot(175,105,3,pale,accent)
        line((177,103),(181,100),width=1.1)
        for x in (187,195,204,209,228,237):
            line((x,104),(x+4,104),width=1)
        box(166,53,54,36,white,accent,1)
        house(171,59,.41)
        line((229,84),(286,84),width=3.7)
        for y in (77,71,65):
            line((229,y),(293,y),width=1)
        box(229,54,35,6,warm,None)
        draw([(137,40),(344,40),(337,31),(144,31)],white)
        box(220,35,41,5,pale,accent,1)
        tree(441,28,54)
        line((355,71),(396,34),ink=accent,width=12)
        line((358,68),(396,34),ink=warm,width=7)
        dot(330,94,35,white,accent)
        dot(330,94,30,pale,accent)
        for j,h in enumerate((9,15,23,32)):
            box(311+j*10,80,7,h,warm if j==3 else accent,None)
        line((309,78),(351,78),width=1.1)
        line((309,97),(322,105),(330,105),(341,115),width=1.5)
        line((334,115),(341,115),(341,108),width=1.5)
    if key=='dispatch':
        # A vehicle with a parts load and dispatch checklist.
        box(112,28,92,106,white)
        box(117,33,82,96,pale,accent,1)
        box(137,125,42,14,accent)
        dot(158,136,6,white,accent)
        for y in (107,89,71,53):
            box(126,y-4,10,10,white)
            if y>=89:
                line((128,y+1),(131,y-2),(137,y+6),ink=warm,width=2)
            line((143,y+3),(189,y+3),width=2)
            line((143,y-2),(175,y-2),width=.9)
        for i in range(2):
            x=61+i*9
            y=28+i*21
            box(x,y,43,21,white)
            box(x+16,y+10,10,11,warm,accent,1)
            line((x+4,y+4),(x+13,y+4),width=1)
        draw([(186,41),(186,111),(327,111),(327,98),(363,98),(388,69),(409,62),(409,41)],white)
        box(192,61,129,43,pale)
        box(186,47,223,8,warm,None)
        draw([(337,70),(337,91),(359,91),(377,70)],accent)
        line((328,55),(328,95),width=1.2)
        line((339,64),(347,64),width=2.4)
        box(399,55,10,6,warm)
        box(182,38,231,6,accent)
        for x in (224,364):
            dot(x,44,16,accent)
            dot(x,44,10,white)
            dot(x,44,5,warm,accent)
        for i in range(3):
            x=217+i*30
            box(x,71,22,23,white)
            box(x+8,84,6,10,warm,accent,1)
            line((x+4,75),(x+9,75),width=1)
        tree(445,28,53)
    if key=='districts':
        # A folded street map with two service areas and a route.
        tree(76,28,52)
        tree(106,28,80)
        house(305,29,1.13)
        tree(442,28,72)
        for x,y,dy,color in [(139,28,14,white),(213,42,-14,pale),(287,28,14,white)]:
            def pt(u,v):
                return x+u,y+v+dy*u/74
            draw([pt(0,0),pt(74,0),pt(74,91),pt(0,91)],color)
            for a,b in [(6,21),(27,42),(48,68)]:
                for v,h in [(7,22),(36,21),(64,20)]:
                    draw([pt(a,v),pt(a,v+h),pt(b,v+h),pt(b,v)],pale if color==white else white,accent,.6)
        line((172,57),(200,62),(216,58),(244,85),(261,78),(274,85),(291,78),(326,85),ink=warm,width=4.7)
        for x,y,r in [(172,57,17),(326,85,20)]:
            draw([(x-r*.8,y+r),(x,y),(x+r*.8,y+r)],accent,accent)
            dot(x,y+r*1.55,r,accent)
            dot(x,y+r*1.55,r*.6,white)
            dot(x,y+r*1.55,r*.35,warm)
        dot(244,85,5,white,accent)
        dot(274,85,5,white,accent)
    line((42,28),(468,28),width=1.8)
    line((99,21),(388,21),width=.7)
    c.restoreState()


class Book:
    def __init__(self,key,paper,folder):
        self.key=key
        self.data=BOOKS[key]
        self.accent,self.pale,self.warm=[HexColor('#'+v) for v in self.data['colors']]
        self.paper=paper
        self.path=folder/(key+'-'+paper+'.pdf')
        size={'a4':A4,'letter':letter}[paper]
        self.x=(size[0]-W)/2
        self.top=(size[1]+792)/2
        self.c=Canvas(str(self.path),pagesize=size,pageCompression=1,invariant=1)
        self.c.setTitle(self.data['title']+' | '+('A4' if paper=='a4' else 'US Letter')+' workbook')
        self.c.setAuthor('Play & Learn')
        self.c.setSubject(self.data['tagline'])
        self.n=0
        self.fields=0

    def line(self,y,x=0,w=W,color=RULE,thick=.6):
        self.c.setLineWidth(thick)
        self.c.setStrokeColor(color)
        self.c.line(self.x+x,self.top-y,self.x+x+w,self.top-y)

    def rect(self,x,y,w,h,color):
        self.c.setFillColor(color)
        self.c.rect(self.x+x,self.top-y-h,w,h,stroke=0,fill=1)

    def text(self,x,y,s,size=11,font='Body',ink=INK,width=None,align='left'):
        width=W-x if width is None else width
        length=pm.stringWidth(s,font,size)
        if length>width+.2:
            raise ValueError((self.key,self.n,'text width',round(length,1),width,s))
        xx=self.x+x+({'right':width-length,'center':(width-length)/2}.get(align,0))
        self.c.setFont(font,size)
        self.c.setFillColor(ink)
        self.c.drawString(xx,self.top-y,s)

    def para(self,x,y,s,width=W,size=11,lead=16,maxlines=2,font='Body',ink=INK):
        lines=[]
        current=''
        for word in s.split():
            nextline=(current+' '+word).strip()
            if current and pm.stringWidth(nextline,font,size)>width:
                lines.append(current)
                current=word
            else:
                current=nextline
        lines.append(current)
        if len(lines)>maxlines:
            raise ValueError((self.key,self.n,'paragraph',len(lines),maxlines,s))
        for i,line in enumerate(lines):
            self.text(x,y+i*lead,line,size,font,ink,width)
        return y+(len(lines)-1)*lead

    def label(self,x,y,s,width=None,align='left'):
        self.text(x,y,s.upper(),9,'Strong',self.accent,width,align)

    def field(self,x,y,width,tip,height=22,limit=None):
        x0=self.x+x
        self.fields+=1
        multiple=height>32
        self.c.acroForm.textfield(
            name=f'{self.key}_{self.n}_{self.fields:02d}',tooltip=tip,
            x=x0+1,y=self.top-y-height+1,width=width-2,height=height-2,
            maxlen=limit or int((width-6)/(5.8 if multiple else 6.3))*(3 if multiple else 1),
            fontName='Courier',fontSize=10,fillColor=white,textColor=INK,
            borderWidth=0,borderColor=white,fieldFlags='multiline' if multiple else '',
            annotationFlags='print')
        self.line(y+height,x,width)

    def check(self,y,tip):
        self.fields+=1
        self.c.acroForm.checkbox(
            name=f'{self.key}_{self.n}_{self.fields:02d}',tooltip=tip,
            x=self.x+1,y=self.top-y-2,size=13,borderWidth=1,
            borderColor=self.accent,fillColor=white,textColor=self.accent,fieldFlags='',
            annotationFlags='print')
        self.text(24,y,tip,10.4,width=W-24)

    def begin(self,n,title='',subtitle=''):
        self.n=n
        self.fields=0
        link='part'+str(n)
        self.c.bookmarkPage(link)
        self.c.addOutlineEntry(LABELS[n-1],link)
        self.rect(0,39,10,10,self.accent)
        self.rect(13,39,4,10,self.warm)
        self.label(25,48,'Play & Learn   /   '+self.data['topic'] if n==1 else self.data['title'])
        self.label(305,48,LABELS[n-1]+'    /    '+str(n).zfill(2),205,'right')
        self.line(61,color=self.accent,thick=1)
        self.line(727,color=self.accent,thick=.9)
        self.text(0,746,'PLAY & LEARN     /     '+('A4' if self.paper=='a4' else 'US LETTER'),8.4,'Strong',self.accent)
        self.text(200,746,self.data['title']+'      /      '+str(n)+' of 6',8.5,'Body',GREY,310,'right')
        if title:
            self.text(0,108,title,26,'Display',self.accent)
            self.para(0,135,subtitle,size=10.9,lead=15,maxlines=3)

    def callout(self,y,heading,body,h=76):
        self.rect(0,y,W,h,self.pale)
        self.rect(0,y,3.5,h,self.accent)
        self.label(15,y+19,heading)
        self.para(15,y+38,body,W-30,size=10.3,lead=15,maxlines=2)

    def cover(self,d):
        self.begin(1)
        self.text(0,127,d['title'],39,'Display',self.accent)
        self.text(0,161,d['tagline'],14.1,'Serif',INK)
        self.c.saveState()
        self.c.translate(self.x,self.top-357)
        illustration(self.c,self.key,self.accent,self.pale,self.warm)
        self.c.restoreState()
        self.para(0,392,d['opener'],size=12.2,lead=18,maxlines=3)
        self.label(0,472,'A 30-minute practice session')
        for j,(label,copy) in enumerate([
            ('01     Try the case','Use page 2, then check the calculations on page 6.'),
            ('02     Enter your figures','Work through pages 3 and 4 with your own records.'),
            ('03     Decide and review','Log the decision on page 5. Revisit it on a date you choose.'),
        ]):
            yy=503+j*29
            self.text(0,yy,label,10.2,'Strong',self.accent,159)
            self.text(167,yy,copy,10.15,'Body',INK,343)
        self.line(580)
        self.text(0,607,d['prompt'],11.1,'Strong',INK)
        self.field(0,616,W,d['prompt'],42,122)
        self.text(0,686,'Print at actual size or type in a PDF reader and save a copy. Calculations are manual.',9.3,'Body',GREY)
        self.text(0,703,'All figures are examples in US dollars. Use a calculator and keep private details off the page.',9.3,'Body',GREY)

    def practice(self,d):
        self.begin(2,d['case'],d['story'])
        self.rect(0,185,W,25,self.accent)
        self.text(10,202,'CASE FILE',9,'Strong',white)
        self.text(151,202,'FIGURES AND ASSUMPTIONS',9,'Strong',white)
        for i,(k,v) in enumerate(d['facts']):
            y=210+i*33
            self.text(10,y+20,k,10,'Strong',self.accent,136)
            self.para(151,y+14 if pm.stringWidth(v,'Body',10)>348 else y+20,v,348,10,13,2)
            self.line(y+33)
        self.label(0,436,'Your calculations')
        self.label(329,436,'Check your work on page 6',181,'right')
        for i,q in enumerate(d['asks']):
            y=466+i*62
            self.text(0,y,str(i+1).zfill(2),11,'Strong',self.accent)
            self.para(28,y,q,W-28,10.35,14,2)
            self.field(28,y+17,W-28,'Question '+str(i+1)+'. '+q,22)

    def worksheet(self,d):
        self.begin(3,d['sheet'],d['intro'])
        self.rect(0,184,W,27,self.accent)
        self.text(11,202,'MEASURE',9,'Strong',white)
        for j,col in enumerate(d['cols']):
            self.text(287+109*j,202,col.upper(),9,'Strong',white,104,'center')
        for i,(k,v) in enumerate(d['rows']):
            y=211+i*47
            self.text(0,y+18,k,10.7,'Strong',INK,277)
            self.text(0,y+34,v,9.45,'Body',GREY,279)
            self.line(y+47,0,277)
            for j,col in enumerate(d['cols']):
                self.field(286+j*115,y+11,109,col+' - '+k,36,22)
        self.text(0,663,d['takeaway'],10.4,'Strong',self.accent)
        self.field(0,667,W,d['takeaway'],40,120)

    def operations(self,d):
        self.begin(4,d['plan'],d['plan_intro'])
        self.label(0,193,'Review before proceeding')
        self.line(202,color=self.accent)
        for i,check in enumerate(d['checks']):
            self.check(228+i*28,check)
        self.rect(0,343,W,27,self.accent)
        self.text(10,361,'WORKING NOTES',9,'Strong',white)
        self.text(335,361,'YOUR FIGURE OR ACTION',9,'Strong',white)
        for i,(k,v) in enumerate(d['lines']):
            y=370+42*i
            self.text(0,y+17,k,10.45,'Strong',INK,300)
            self.text(0,y+32,v,9.35,'Body',GREY,309)
            self.line(y+42,0,304)
            self.field(314,y+4,196,k,38,50)
        self.callout(643,'Before you decide',d['caution'],66)

    def journal(self,d):
        self.begin(5,'Decision log',d['log'])
        self.label(0,193,'Decision owner')
        self.label(266,193,'Review date')
        self.field(0,198,249,'Decision owner')
        self.field(266,198,244,'Review date')
        self.text(0,249,d['decision'],10.7,'Strong',INK)
        self.field(0,255,W,d['decision'],40,120)
        self.text(0,322,'What would make you pause or reverse this decision?',10.7,'Strong',INK)
        self.field(0,329,W,'Stop condition',40,120)
        self.label(0,398,'Follow-up record')
        self.rect(0,409,W,27,self.accent)
        columns=[('Date',0,68),(d['logcols'][0],76,126),(d['logcols'][1],210,124),(d['logcols'][2],342,168)]
        for label,x,w in columns:
            self.text(x+5,427,label,9.15,'Strong',white,w-8)
        for i in range(4):
            for label,x,w in columns:
                self.field(x,441+i*46,w,'Review '+str(i+1)+' - '+label,41,10 if x==0 else int(w/4))
        self.text(0,651,'What changed, and what will you do next?',10.7,'Strong',self.accent)
        self.field(0,659,W,'Next decision and action',48,135)

    def solutions(self,d):
        self.begin(6,'Worked answers','Compare your reasoning with the steps below. Keep full precision until the last calculation, then round currency to cents and rates to two decimal places.')
        for i,(k,math,body) in enumerate(d['answers']):
            y=187+i*110
            self.rect(0,y,29,26,self.pale)
            self.text(0,y+17,str(i+1).zfill(2),10.5,'Strong',self.accent,29,'center')
            self.text(41,y+17,k,14,'Display',self.accent,469)
            self.text(41,y+41,math,10.3,'Strong',INK,469)
            self.para(41,y+61,body,469,10.25,14.5,3)
            if i<3: self.line(y+99)
        self.callout(638,'Keep in mind',d['closing'],71)

    def render(self):
        for draw in (self.cover,self.practice,self.worksheet,self.operations,self.journal,self.solutions):
            draw(self.data)
            self.c.showPage()
        self.c.save()


def verify_pdf(book):
    from pypdf import PdfReader
    pdf=PdfReader(book.path)
    assert len(pdf.pages)==6 and pdf.metadata.title.startswith(book.data['title'])
    assert book.path.stat().st_size < 20_000_000
    fields=pdf.get_fields()
    # The generator creates flat fields. Each visible widget must be the very
    # object listed in AcroForm so a saved entry cannot hide behind a duplicate.
    canonical={ref.get_object()['/T']:ref.idnum for ref in pdf.trailer['/Root']['/AcroForm']['/Fields']}
    assert set(canonical)==set(fields)
    widgets=[]
    for i,page in enumerate(pdf.pages):
        text=page.extract_text()
        assert book.data['title'] in text and str(i+1)+' of 6' in text
        if i==5:
            for _,formula,_ in book.data['answers']:
                assert formula in text
        rects=[]
        annotations=page.get('/Annots',[])
        assert len(annotations)==(1,4,19,10,21,0)[i]
        for j,ref in enumerate(annotations):
            obj=ref.get_object()
            key=f'{book.key}_{i+1}_{j+1:02d}'
            assert obj['/T']==key and canonical[key]==ref.idnum and obj.get('/TU')
            check=i==3 and j<4
            assert obj['/FT']==('/Btn' if check else '/Tx')
            assert obj['/V']==('/Off' if check else '')
            assert obj['/Subtype']=='/Widget' and obj['/AP']['/N']
            assert obj['/T'] in fields and obj['/F'] & 4
            lo,bottom,hi,top=map(float,obj['/Rect'])
            assert 35<=lo<hi<=float(page.mediabox.width)-35 and 35<=bottom<top<=float(page.mediabox.height)-35
            assert all(lo>=r or hi<=l or top<=b or bottom>=t for l,b,r,t in rects)
            rects.append((lo,bottom,hi,top))
            widgets.append(obj['/T'])
    assert len(widgets)==len(fields)==len(set(widgets))==55
    print(book.path.name,book.path.stat().st_size,'bytes',len(fields),'fields')


if __name__=='__main__':
    parser=ArgumentParser(description=__doc__)
    parser.add_argument('--output',type=Path,default=Path(__file__).resolve().parents[1]/'data'/'play-learn')
    parser.add_argument('--verify',action='store_true')
    args=parser.parse_args()
    args.output.mkdir(parents=True,exist_ok=True)
    verify_math()
    fonts()
    for name in BOOKS:
        for media in ('letter','a4'):
            current=Book(name,media,args.output)
            current.render()
            if args.verify:
                verify_pdf(current)
