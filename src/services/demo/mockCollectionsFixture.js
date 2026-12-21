import { generateCollectionDraft } from "../ar/collectionMessageDraft.js";

const invoices = [
  ["Hawthorne Builders", "Alex Morgan", 4200, -14],
  ["Oakwood Properties", "Taylor Reed", 2800, -7],
  ["Riverside Homes", "Jamie Parker", 1650, -3],
  ["Johnson Residence", "Maya Johnson", 3200, 5],
  ["Summit Commercial", "Casey Brooks", 2450, 12],
  ["Smith Kitchen Refresh", "Avery Smith", 1800, 24],
  ["Cedar Grove Estates", "Sam Wilson", 3650, 38],
  ["Maple Street Partners", "Jordan Lee", 2250, 52],
  ["Brown Bath Remodel", "Jordan Brown", 1450, 67],
  ["Lakeview Property Group", "Morgan Hayes", 1900, 83],
  ["Westfield Homes", "Riley Carter", 1200, 104],
  ["Pinecrest Development", "Drew Bennett", 950, 118],
];

export function createMockCollectionsInvoices(now = new Date()) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const relativeDate = (daysAgo) => {
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - daysAgo);
    return date.toISOString().slice(0, 10);
  };
  return invoices.map(([customer, contact, balance, daysOverdue], index) => {
    const row = {
      id: `mock-ar-${index + 1}`,
      qbo_invoice_id: `mock-ar-${index + 1}`,
      doc_number: String(1042 + index),
      customer_display_name: customer,
      client_name: customer,
      contact_name: contact,
      customer_company_name: customer,
      customer_given_name: contact.split(" ")[0],
      customer_family_name: contact.split(" ").slice(1).join(" "),
      customer_email: `${contact.toLowerCase().replaceAll(" ", ".")}@example.com`,
      balance,
      amount_due: balance,
      due_date: relativeDate(daysOverdue),
      txn_date: relativeDate(daysOverdue + 30),
      days_overdue: Math.max(0, daysOverdue),
      status: "unpaid",
    };
    const drafted = daysOverdue > 7 && index % 2 === 0;
    const draftedAt = new Date(now.getTime() - 2 * 86400000).toISOString();
    row.followups = {
      draft_count: drafted ? 1 : 0,
      last_drafted_at: drafted ? draftedAt : null,
      rounds: drafted ? [{ round: 1, status: "drafted", drafted_at: draftedAt, ...generateCollectionDraft(row, 1) }] : [],
    };
    return row;
  });
}
