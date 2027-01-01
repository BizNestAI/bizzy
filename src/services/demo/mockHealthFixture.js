// Calendar-based values shared by the Mock Mode Health cards and charts.
const revenue = [41800, 43600, 45200, 46800, 44500, 47200, 48900, 45800, 47100, 46300, 50400, 48200];
const expenses = [31400, 32500, 33000, 33700, 32600, 33850, 35200, 33400, 34200, 33100, 35900, 34580];

export function mockHealthMonth(year, month) {
  const date = new Date(Number(year), Number(month) - 1, 1);
  const index = date.getMonth();
  const factor = 1 + (date.getFullYear() - 2026) * 0.035;
  const totalRevenue = Math.round(revenue[index] * factor);
  const totalExpenses = Math.round(expenses[index] * factor);
  const netProfit = totalRevenue - totalExpenses;
  return { totalRevenue, totalExpenses, netProfit, profitMargin: netProfit / totalRevenue * 100 };
}

export function mockHealthFinancials(year, month) {
  const current = mockHealthMonth(year, month);
  const prior = mockHealthMonth(year, Number(month) - 1);
  return {
    mtdRevenue: current.totalRevenue, mtdExpenses: current.totalExpenses,
    mtdProfit: current.netProfit, profitMarginPct: current.profitMargin,
    prevMonth: { revenue: prior.totalRevenue, expenses: prior.totalExpenses,
      profit: prior.netProfit, profitMarginPct: prior.profitMargin },
  };
}
