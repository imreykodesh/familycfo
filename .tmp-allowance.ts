// Temporary (deleted after use): the allowance's inputs on a copy of the real database.
import Database from 'better-sqlite3';
import { join } from 'path';
const live = join(process.env.APPDATA!, 'FamilyCFO', 'household', 'bank.db');
const copy = join(process.env.TEMP!, 'fcfo-allowance-copy.db');
const src = new Database(live, { readonly: true, fileMustExist: true });
await src.backup(copy);
src.close();
process.env.BANK_DB = copy;
const { getDb } = await import('./src/db/connection.js');
const { buildForecast } = await import('./src/analytics/forecast.js');
const { buildAllowance, committedCardAmount } = await import('./src/analytics/allowance.js');
const { upcomingCardCharges } = await import('./src/analytics/cards.js');
const { loadTransactions } = await import('./src/analytics/common.js');
const db = getDb();
const f = buildForecast(db, {});
console.log('asOf', f.asOf, 'period', f.period.start, '→', f.period.end, 'buffer', f.buffer);
for (const a of f.accounts) console.log('account', a.accountId, 'start', a.startBalance, 'balanceDate', (a as any).balanceDate ?? '');
const txs = loadTransactions(db);
const charges = upcomingCardCharges(db, txs, f.asOf);
for (const c of charges) console.log('card charge', c.cardAccountId, c.chargeDate, 'expected', c.expectedAmount, 'known', c.knownAmount,
  'inst', c.projectedInstallments, 'fixed', c.projectedFixed, 'planned', c.projectedPlanned, 'committed', committedCardAmount(c), 'pays from', (c as any).bankAccountId ?? '');
console.log('--- forecast events (to period end)');
for (const e of f.events.filter(e => e.date > f.asOf && e.date <= f.period.end).sort((a, b) => a.date.localeCompare(b.date))) {
  console.log(e.date, e.source, e.kind, e.accountId, Math.round(e.amount), e.name);
}
const al = buildAllowance(db, { forecast: f });
console.log('--- allowance', JSON.stringify({ perDay: al.perDay, lowest: al.lowest, startBalance: al.startBalance, incoming: al.incoming, outgoing: al.outgoing, status: al.status, nextIncome: al.nextIncome, shortfall: al.shortfall }));
console.log('total', JSON.stringify(f.total));
