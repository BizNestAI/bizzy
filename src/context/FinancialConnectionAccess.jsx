import { createContext, useContext } from 'react';

export const FinancialConnectionAccess = createContext({ readOnly: false, savedHistory: false });
export function useFinancialConnectionAccess() {
  return useContext(FinancialConnectionAccess);
}
