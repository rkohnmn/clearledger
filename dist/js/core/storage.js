/**
 * Local-first persistence adapter using IndexedDB with safe localStorage fallback.
 * Also handles JSON workspace backup/restore and RFC 4180 CSV export.
 */

const DB_NAME = 'clearledger_db_v1';
const STORE_NAME = 'workspace';
const WORKSPACE_KEY = 'state_v1';
const FALLBACK_KEY = 'clearledger_workspace_v1';

export const DEFAULT_WORKSPACE = {
  version: 1,
  isSample: false,
  transactions: [],
  customRules: [],
  decisions: {},
  budgets: {
    Groceries: 650,
    Dining: 300,
    Shopping: 250,
    Subscriptions: 180,
    Transport: 220,
  },
  preferences: {
    theme: 'light',
    currency: 'USD',
  },
};

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

export async function loadWorkspace() {
  try {
    const db = await openDatabase();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(WORKSPACE_KEY);
      req.onsuccess = () => {
        db.close();
        resolve(mergeWithDefaults(req.result));
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return loadFallback();
  }
}

export async function saveWorkspace(workspace) {
  const payload = {
    version: 1,
    isSample: Boolean(workspace.isSample),
    transactions: Array.isArray(workspace.transactions) ? workspace.transactions : [],
    customRules: Array.isArray(workspace.customRules) ? workspace.customRules : [],
    decisions: workspace.decisions || {},
    budgets: workspace.budgets || {},
    preferences: workspace.preferences || DEFAULT_WORKSPACE.preferences,
  };

  try {
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(payload, WORKSPACE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    saveFallback(payload);
  }
}

export async function wipeWorkspace() {
  try {
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // Fallback wipe handled below
  }
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(FALLBACK_KEY);
  }
}

function loadFallback() {
  if (typeof localStorage === 'undefined') return structuredClone(DEFAULT_WORKSPACE);
  try {
    const raw = localStorage.getItem(FALLBACK_KEY);
    if (!raw) return structuredClone(DEFAULT_WORKSPACE);
    return mergeWithDefaults(JSON.parse(raw));
  } catch {
    return structuredClone(DEFAULT_WORKSPACE);
  }
}

function saveFallback(payload) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(payload));
  } catch {
    // Storage quota exceeded; caller continues in memory
  }
}

function mergeWithDefaults(stored) {
  if (!stored || typeof stored !== 'object') {
    return structuredClone(DEFAULT_WORKSPACE);
  }
  return {
    ...structuredClone(DEFAULT_WORKSPACE),
    ...stored,
    budgets: { ...DEFAULT_WORKSPACE.budgets, ...(stored.budgets || {}) },
    preferences: { ...DEFAULT_WORKSPACE.preferences, ...(stored.preferences || {}) },
  };
}

/**
 * Serialize transactions into a clean RFC 4180 CSV string for spreadsheet export.
 *
 * Text cells that begin with a formula-trigger character (=, +, -, @, tab, CR)
 * are prefixed with a single quote so Excel/Sheets cannot execute them as
 * formulas (CSV injection from imported bank descriptions). The numeric Amount
 * column is never prefixed.
 */
export function exportTransactionsToCSV(transactions) {
  const headers = ['Date', 'Account', 'Merchant', 'Description', 'Category', 'Type', 'Amount'];
  const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
  const escapeCell = (val, { isText = true } = {}) => {
    let str = String(val ?? '');
    if (isText && FORMULA_TRIGGER.test(str)) {
      str = `'${str}`;
    }
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines = [headers.join(',')];
  for (const tx of transactions) {
    const type = tx.isTransfer ? 'Transfer' : tx.amount >= 0 ? 'Income' : 'Expense';
    lines.push(
      [
        escapeCell(tx.date),
        escapeCell(tx.account),
        escapeCell(tx.merchant),
        escapeCell(tx.description),
        escapeCell(tx.category),
        escapeCell(type),
        escapeCell(tx.amount.toFixed(2), { isText: false }),
      ].join(',')
    );
  }
  return lines.join('\r\n');
}

/**
 * A transaction entry is only safe to keep when every field the app relies on
 * has the expected type: string date, finite numeric amount, string merchant
 * and string account. Anything else would crash later (e.g. tx.amount.toFixed
 * in CSV export and analytics).
 */
function isValidTransactionEntry(tx) {
  return (
    tx !== null &&
    typeof tx === 'object' &&
    !Array.isArray(tx) &&
    typeof tx.date === 'string' &&
    tx.date.trim() !== '' &&
    typeof tx.amount === 'number' &&
    Number.isFinite(tx.amount) &&
    typeof tx.merchant === 'string' &&
    typeof tx.account === 'string'
  );
}

function sanitizeBudgets(budgets) {
  if (!budgets || typeof budgets !== 'object' || Array.isArray(budgets)) return {};
  const clean = {};
  for (const [category, value] of Object.entries(budgets)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      clean[category] = value;
    }
  }
  return clean;
}

/**
 * Validate and parse an imported JSON backup file.
 *
 * Malformed transaction entries are dropped instead of crashing later; the
 * returned workspace carries `skippedImportRows` so the caller can tell the
 * user how many entries were rejected. `budgets` values must be finite
 * numbers and `decisions` must be a plain object.
 */
export function parseWorkspaceBackup(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error('Invalid JSON backup file.', { cause: err });
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.transactions)) {
    throw new Error('Backup file is missing a valid transactions array.');
  }

  const transactions = [];
  let skippedImportRows = 0;
  for (const tx of parsed.transactions) {
    if (isValidTransactionEntry(tx)) {
      transactions.push(tx);
    } else {
      skippedImportRows += 1;
    }
  }

  const decisions =
    parsed.decisions && typeof parsed.decisions === 'object' && !Array.isArray(parsed.decisions)
      ? parsed.decisions
      : {};

  const workspace = mergeWithDefaults({
    ...parsed,
    transactions,
    budgets: sanitizeBudgets(parsed.budgets),
    decisions,
  });
  workspace.skippedImportRows = skippedImportRows;
  return workspace;
}
