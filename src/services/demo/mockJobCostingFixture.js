// Unassigned activity only: existing demo job totals and sources stay intact.
const activity = [
  ["Home Depot", "Deck lumber and fasteners", -284.67, "Job Materials", "materials"],
  ["Ferguson", "Kitchen plumbing fixtures", -486.32, "Job Materials", "materials"],
  ["United Rentals", "Equipment rental", -210, "Equipment Rental", "equipment"],
  ["Cedar Supply Co.", "Cedar boards and railing supplies", -642.18, "Job Materials", "materials"],
  ["Crew Payroll", "Weekly crew labor", -1280, "Direct Labor", "labor"],
  ["Sherwin-Williams", "Interior paint and primer", -176.45, "Job Materials", "materials"],
  ["Shell", "Work truck fuel", -68.42, "Vehicle expenses", "vehicle"],
  ["Amazon Business", "Safety gear and jobsite supplies", -94.89, "Supplies", "supplies"],
  ["Lowe’s", "Cabinet hardware and trim", -325.76, "Job Materials", "materials"],
  ["Ace Hardware", "Fasteners and hand tools", -83.54, "Tools & Equipment", "tools"],
  ["Metro Electric", "Electrical subcontractor labor", -750, "Subcontractors", "subcontractors"],
  ["Waste Management", "Jobsite debris pickup", -165, "Waste Removal", "waste"],
  ["Floor & Decor", "Bathroom tile and grout", -438.90, "Job Materials", "materials"],
  ["Oak Street Cafe", "Crew lunch", -56.28, "Meals", "meals"],
  ["Sunbelt Rentals", "Tile saw rental", -125, "Equipment Rental", "equipment"],
];

export function createMockJobCostingActivity(now = new Date()) {
  return Array.from({ length: 150 }, (_, index) => {
    const [vendor, description, amount, accountName, accountKey] = activity[index % activity.length];
    const date = new Date(now);
    date.setDate(date.getDate() - 1 - Math.floor(index / 3));
    const dateString = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    return {
      id: `demo-job-costing-activity-${index + 1}`,
      date: dateString,
      vendor,
      description: `${description} · Order ${4100 + index}`,
      amount: Number((amount * (1 + Math.floor(index / activity.length) * 0.035)).toFixed(2)),
      direction: "OUTFLOW",
      accountName,
      accountId: `qbo-demo-${accountKey}`,
      qboType: "Expense",
      financialRole: "expense",
    };
  });
}
