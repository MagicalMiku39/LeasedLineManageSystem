import React, { useEffect, useRef, useState } from 'react';
import { Building2, Cable, FileText, List, Search } from 'lucide-react';
import { isAbort, requestJson } from '../api.js';
import { statusTone } from '../ledger/config.js';

const pauseMs = 160;
const empty = { words: '', groups: [], lines: [], contracts: [] };

/** Whether Ctrl+K may open the search: not over a dialog that is waiting for an answer. */
export const searchAllowed = () => !document.querySelector('.modal-mask, dialog[open]');

/**
 * One search for groups, lines and contracts, over whatever page is open. Arrow keys choose, Enter
 * opens; the last row takes the words to the ledger's own search, which also looks at addresses.
 */
export default function SearchPalette({ onClose, onGroup, onLine, onContract, onLedger }) {
  const [typed, setTyped] = useState('');
  const [found, setFound] = useState(empty);
  const [state, setState] = useState({ loading: false, error: '' });
  const [active, setActive] = useState(0);
  const list = useRef(null);
  const words = typed.trim();

  useEffect(() => {
    const opener = document.activeElement;
    return () => { if (document.activeElement === document.body && opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);

  useEffect(() => {
    if (words.length < 2) {
      setFound(empty);
      setState({ loading: false, error: '' });
      return undefined;
    }
    const controller = new AbortController();
    setState({ loading: true, error: '' });
    const timer = setTimeout(() => {
      requestJson(`/search?q=${encodeURIComponent(words)}`, { signal: controller.signal })
        .then((data) => { setFound(data); setActive(0); setState({ loading: false, error: '' }); })
        .catch((error) => { if (!isAbort(error)) setState({ loading: false, error: error.message }); });
    }, pauseMs);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [words]);

  const sections = [
    { title: '集团', icon: Building2, rows: found.groups.map((row) => ({ key: `g${row.code}`, name: row.name || '未填写集团名称', detail: row.code, run: () => onGroup(row.code) })) },
    { title: '专线', icon: Cable, rows: found.lines.map((row) => ({ key: `l${row.id}`, name: row.name || row.groupName || '未填写专线名称', detail: [row.productCode, row.productName].filter(Boolean).join(' · ') || '—', status: row.status, run: () => onLine(row.id) })) },
    { title: '合同', icon: FileText, rows: found.contracts.map((row) => ({ key: `c${row.id}`, name: row.name || row.groupName || '未填写合同名称', detail: [row.contractNo || row.serialNo, row.groupName].filter(Boolean).join(' · ') || '—', run: () => onContract(row.id) })) },
    { title: '', icon: List, rows: words.length > 1 ? [{ key: 'ledger', name: `在台账明细中搜索“${words}”`, detail: '还会查地址、产品和客户经理', run: () => onLedger(words) }] : [] }
  ].filter((section) => section.rows.length > 0);
  const rows = sections.flatMap((section) => section.rows);
  const current = Math.min(active, rows.length - 1);
  const nothing = words.length > 1 && !state.loading && !state.error && found.words === words && rows.length === 1;

  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [current]);

  function choose(row) {
    onClose();
    row.run();
  }

  function onKeyDown(event) {
    // Whatever lies under the search keeps its own Escape and arrows for later.
    event.stopPropagation();
    if (event.key === 'Escape') onClose();
    else if (event.key === 'Tab') event.preventDefault();
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length) setActive((current + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length);
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && rows[current] && (found.words === words || rows[current].key === 'ledger')) {
      event.preventDefault();
      choose(rows[current]);
    }
  }

  return (
    <div className="search-mask" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={onKeyDown}>
      <div className="search-palette" role="dialog" aria-modal="true" aria-label="全局搜索">
        <label className="search-palette-field">
          <Search size={18} aria-hidden="true" />
          <input
            autoFocus
            role="combobox"
            aria-expanded={rows.length > 0}
            aria-controls="search-results"
            aria-activedescendant={rows[current] ? `search-${rows[current].key}` : undefined}
            aria-label="搜索集团、专线或合同"
            placeholder="集团、专线、合同的名称或编码"
            autoComplete="off"
            spellCheck={false}
            maxLength={60}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
          <button type="button" onClick={onClose}>关闭</button>
        </label>
        {(words.length > 0 || state.error) && (
          <div className="search-results" id="search-results" role="listbox" aria-label="搜索结果" aria-busy={state.loading} ref={list}>
            {state.error && <p role="alert" className="operations-error">搜索失败：{state.error}</p>}
            {words.length === 1 && <p>再输入一个字</p>}
            {nothing && <p role="status">没有找到集团、专线或合同</p>}
            {sections.map((section) => {
              const Icon = section.icon;
              return (
                <div key={section.title || 'more'} role="group" aria-label={section.title || '更多'}>
                  {section.title && <h3>{section.title}</h3>}
                  {section.rows.map((row) => {
                    const index = rows.indexOf(row);
                    return (
                      <div
                        key={row.key}
                        id={`search-${row.key}`}
                        role="option"
                        aria-selected={index === current}
                        className="search-result"
                        onPointerMove={() => { if (index !== current) setActive(index); }}
                        onClick={() => choose(row)}
                      >
                        <Icon size={16} aria-hidden="true" />
                        <span><strong>{row.name}</strong><small>{row.detail}</small></span>
                        {row.status && <span className={`status-dot ${statusTone(row.status)}`}>{row.status}</span>}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
