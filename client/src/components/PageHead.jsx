import React, { createContext, useContext, useState } from 'react';
import { createPortal } from 'react-dom';

const SideContext = createContext(null);

// A page under its title row: the name of the menu, the pages beside this one, and on the right
// what applies to the whole page (the month, how fresh the data is). The row stays while the
// page under it changes; a page deeper down puts its own controls there with PageSide.
export default function PageFrame({ title, tabs, side, children }) {
  const [slot, setSlot] = useState(null);
  return (
    <SideContext.Provider value={slot}>
      <div className="page-head">
        <h2>{title}</h2>
        {tabs}
        <div className="page-head-side">
          {side}
          <div className="page-head-slot" ref={setSlot} />
        </div>
      </div>
      {children}
    </SideContext.Provider>
  );
}

export function PageSide({ children }) {
  const slot = useContext(SideContext);
  return slot ? createPortal(children, slot) : null;
}
