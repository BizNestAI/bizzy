// Books-screen fixtures only. Relative dates keep filming sessions populated.
const purchases = [
  ["Home Depot", "THE HOME DEPOT #445", -182.50, "coa-tools", "Tools & Equipment"],
  ["Shell", "SHELL FUEL #2458", -64.23, "coa-fuel", "Fuel"],
  ["Amazon Business", "AMAZON BUSINESS SUPPLIES", -128.49, "coa-supplies", "Supplies"],
  ["United Rentals", "UNITED RENTALS #9912", -315, "coa-tools", "Tools & Equipment"],
  ["Adobe", "ADOBE CREATIVE CLOUD", -59.99, "coa-software", "Software"],
  ["Google Ads", "GOOGLE ADS CAMPAIGN", -240, "coa-advertising", "Advertising"],
  ["Staples", "STAPLES OFFICE SUPPLIES", -86.72, "coa-supplies", "Supplies"],
  ["Oak Street Cafe", "OAK STREET CAFE TEAM LUNCH", -48.60, "coa-meals", "Meals & Entertainment"],
  ["Lowe’s", "LOWES TOOLS AND EQUIPMENT", -224.18, "coa-tools", "Tools & Equipment"],
  ["QuickBooks", "INTUIT SOFTWARE SUBSCRIPTION", -90, "coa-software", "Software"],
  ["Lyft", "LYFT BUSINESS RIDE", -28.45, "coa-travel", "Travel"],
  ["Ace Hardware", "ACE HARDWARE SUPPLIES", -73.26, "coa-supplies", "Supplies"],
];

const savingsActivity = [
  ["First National Bank", "MONTHLY INTEREST CREDIT", 38.42, "coa-income-sales", "Income - Sales"],
  ["First National Bank", "BUSINESS SAVINGS SERVICE FEE", -12, "coa-other", "Other Expenses"],
  ["Oakwood Properties", "PROJECT RESERVE DEPOSIT", 1850, "coa-income-services", "Income - Services"],
  ["Summit Commercial", "CONTRACT MILESTONE DEPOSIT", 2640, "coa-income-services", "Income - Services"],
  ["Harbor Accounting", "QUARTERLY ADVISORY SERVICES", -225, "coa-prof-services", "Professional Services"],
  ["Riverside Homes", "PROJECT COMPLETION DEPOSIT", 3250, "coa-income-services", "Income - Services"],
];

export function createMockBooksTransactions(accounts, now = new Date()) {
  const dateAt = (daysAgo) => {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  return accounts.flatMap((account, accountIndex) =>
    ["needs_review", "handled", "posted"].flatMap((bucket, bucketIndex) =>
      Array.from({ length: { needs_review: 3, handled: 24, posted: 180 }[bucket] }, (_, index) => {
        const activity = /savings/i.test(account.type) ? savingsActivity : purchases;
        const [vendor, description, amount, glAccountId, glAccountName] = activity[(index + accountIndex * 3 + bucketIndex) % activity.length];
        // Posted activity spans 60 recent days so the default 90-day view
        // includes the complete history, with several transactions per day.
        const date = dateAt(1 + (bucket === "posted" ? Math.floor(index / 3) : index) + bucketIndex * 2);
        const postAfter = new Date(now.getTime() + (4 + index % 20) * 3600000).toISOString();
        return {
          id: `mock-books-${account.id}-${bucket}-${index + 1}`,
          accountId: account.id,
          currentAccount: account.name,
          date, vendor, description,
          amount: Number((amount * (1 + Math.floor(index / activity.length) * 0.07)).toFixed(2)),
          suggestedAccountId: glAccountId, glAccountId, glAccountName,
          suggestedCategory: glAccountName,
          reason: "Matches similar business transactions and prior categorization.",
          confidence: index % 4 === 0 ? "medium" : "high",
          status: bucket === "handled" ? (index % 3 === 0 ? "approved" : "auto_approved") : bucket,
          flagged: bucket === "needs_review" && index % 7 === 0,
          ...(bucket === "handled" ? {
            canEdit: true,
            final_qbo_account_id: glAccountId,
            final_qbo_account_name: glAccountName,
            ...(index === 11 ? {
              posting_status: "blocked",
              post_error: "possible_qbo_duplicate",
            } : {
              post_after: postAfter, postAfter, posting_status: "scheduled",
            }),
          } : {}),
          ...(bucket === "posted" ? { posted_at: `${date}T15:00:00.000Z`, posting_status: "posted", qbo_txn_id: `mock-qbo-${accountIndex}-${index}` } : {}),
        };
      })
    )
  );
}
