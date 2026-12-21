export function buildMockDeductionsWorkspace(rows, year) {
  const pending = rows.filter(row => row.taxCategory === "unclassified" && row.requiresReview);
  const reviewed = rows.filter(row => row.classificationStatus === "user_confirmed");
  const estimated = rows.filter(row => !row.requiresReview && row.classificationStatus !== "user_confirmed");
  const questionGroups = [...new Set(pending.map(row => row.qboAccountName))].map(account => {
    const members = pending.filter(row => row.qboAccountName === account);
    return {
    id: `mock-category-${account}`, decisionType: "category_confirmation",
    resolutionTitle: "Choose a tax category", qboAccountName: account,
    rows: members, pendingRows: members, reviewedRows: [],
    months: [...new Set(members.map(row => row.date.slice(0, 7)))],
    pendingCount: members.length, actionableTransactionCount: members.length,
    categoryTransactionCount: members.length, transactionCount: members.length,
    reviewedCount: 0, alreadyResolvedCount: 0, explicitlyExcludedCount: 0,
    actionableGrossAmountCents: Math.round(members.reduce((sum, row) => sum + row.absoluteAmount, 0) * 100),
  }; });
  const summary = {
    taxYear: year, evaluatedTransactionCount: rows.length, matrixIncludedCount: rows.length,
    estimatedDeductibleAmount: rows.filter(row => !row.requiresReview).reduce((sum, row) => sum + Number(row.deductibleAmount || 0), 0),
    questionsForYouGroupCount: questionGroups.length, questionGroupCount: questionGroups.length,
    questionCoveredUniqueCount: pending.length,
    treatmentCounts: { reviewed: reviewed.length, estimated: estimated.length, needs_input: rows.length - reviewed.length - estimated.length },
    refreshedAt: new Date().toISOString(),
  };
  return { ...summary, questionGroups };
}

export function mockDeductionPreview(group) {
  const transactions = group?.pendingRows || [];
  return {
    previewId: `mock-preview:${group.id}`, transactions, actionableCount: transactions.length,
    totalGroupCount: transactions.length, previouslyReviewedCount: 0,
  };
}
