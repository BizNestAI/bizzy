// Mileage is a deduction from saved driving records, not another expense
// transaction. Select the display from the saved vehicle method; source
// membership and All Transactions remain unchanged.
export function separateMileageMatrixRows(categories = [], vehicles = []) {
  const methods = vehicles.map(vehicle => vehicle.election?.method).filter(Boolean);
  const standardMileageOnly = methods.length > 0 && methods.every(method => method === 'standard_mileage');
  const actualExpensesOnly = methods.length > 0 && methods.every(method => method === 'actual_expenses');
  return categories.flatMap(category => {
    const hasMileage = Number(category.mileageAnnualDeductionAmount || 0) !== 0 ||
      Object.values(category.months || {}).some(month => Number(month.mileageDeductionAmount || 0) !== 0);
    const isVehicle = category.categoryKey === 'vehicle_expense';
    if (!hasMileage && !(isVehicle && standardMileageOnly)) return [category];
    const expenseMonths = {};
    const mileageMonths = {};
    for (const [key, month] of Object.entries(category.months || {})) {
      const { mileageDeductionAmount, mileageBusinessMiles, mileageSource, mileageLabel, ...expense } = month;
      expenseMonths[key] = expense;
      mileageMonths[key] = { mileageDeductionAmount, mileageBusinessMiles, mileageSource, mileageLabel };
    }
    const mileage = {
      categoryKey: `${category.categoryKey}_mileage`, categoryLabel: 'Mileage deduction',
      mileageOnly: true, transactionCount: 0, identityManifest: [], months: mileageMonths,
      mileageAnnualDeductionAmount: category.mileageAnnualDeductionAmount,
      mileageUnallocatedDeductionAmount: category.mileageUnallocatedDeductionAmount,
    };
    const expenses = { ...category, months: expenseMonths, mileageAnnualDeductionAmount: 0, mileageUnallocatedDeductionAmount: 0 };
    if (isVehicle && actualExpensesOnly) return Number(category.transactionCount || 0) ? [expenses] : [];
    // Keep genuine expense deductions visible if different vehicles or protected
    // prior decisions contribute them. Never silently hide a counted deduction.
    const hasExpenseDeduction = Object.values(expenseMonths).some(month => Number(month.deductibleAmount || 0) !== 0);
    if (isVehicle && standardMileageOnly && !hasExpenseDeduction) return [mileage];
    return Number(category.transactionCount || 0) ? [expenses, mileage] : [mileage];
  });
}
