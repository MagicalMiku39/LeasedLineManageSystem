import { createContext, useContext } from 'react';

// The group whose panel is open, so the list beside it can show which row that is. Null inside
// the panel itself, where every row belongs to it.
export const OpenGroupContext = createContext(null);

/** Gives a row its aria-current when its group is the open one. */
export function useOpenGroupMark() {
  const open = useContext(OpenGroupContext);
  return (groupCode) => (open && String(groupCode) === String(open) ? 'true' : undefined);
}
