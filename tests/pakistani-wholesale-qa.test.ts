import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { offlineDb } from '../src/lib/db/offline-db';
import {
  createOfflineSale,
  createOfflineReturn,
  recordOfflineStock,
  saveOfflineProduct
} from '../src/lib/db/offline-operations';
import { recordLocalAction, type Loan } from '../src/lib/db/offline-ledger';
import { applyCloudSnapshot, type CloudSnapshot, syncEngine } from '../src/lib/sync/sync-engine';
import { tradingTotals } from '../src/lib/reports';
import { roundMoney } from '../src/lib/calculations';

test('Pakistani Wholesale QA: Biscuits, Sweets, Washing Powder, Soaps, Oil & Tea full lifecycle + Multi-Machine Sync', async () => {
  const pg = new PGlite();
  try {
    const owner = crypto.randomUUID();
    await pg.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select '${owner}'::uuid $$;
      create function auth.jwt() returns jsonb language sql stable as $$ select '{"email":"aziz@gmail.com"}'::jsonb $$;
      insert into auth.users values('${owner}');
    `);

    for (const name of [
      '001_initial_schema',
      '002_wholesale_core',
      '003_fix_reset_shop_data',
      '004_durable_offline_sync'
    ]) {
      const sql = (await readFile(`supabase/migrations/${name}.sql`, 'utf8')).replace(
        /create extension if not exists pgcrypto;/gi,
        ''
      );
      await pg.exec(sql);
    }
    await pg.query('select public.claim_shop_admin()');

    // Clear local IndexedDB to start clean on Machine A
    for (const table of offlineDb.tables) await table.clear();
    await offlineDb.settings.put({ key: 'owner_id', value: owner });

    const today = new Date().toISOString().slice(0, 10);

    // 1. Create Pakistani wholesale catalog
    const sooper = await saveOfflineProduct({
      name: 'Peek Freans Sooper Biscuit',
      unit: 'Carton',
      purchaseCost: 1200,
      salePrice: 1350,
      minimumStock: 10,
      openingStock: 50
    });
    const eclairs = await saveOfflineProduct({
      name: 'Candyland Eclairs Jar',
      unit: 'Jar',
      purchaseCost: 450,
      salePrice: 550,
      minimumStock: 8,
      openingStock: 40
    });
    const surf = await saveOfflineProduct({
      name: 'Surf Excel 1kg',
      unit: 'Pack',
      purchaseCost: 520,
      salePrice: 600,
      minimumStock: 20,
      openingStock: 100
    });
    const lux = await saveOfflineProduct({
      name: 'Lux Soap 115g',
      unit: 'Dozen',
      purchaseCost: 960,
      salePrice: 1100,
      minimumStock: 5,
      openingStock: 30
    });
    const dalda = await saveOfflineProduct({
      name: 'Dalda Cooking Oil 5L',
      unit: 'Tin',
      purchaseCost: 2500,
      salePrice: 2750,
      minimumStock: 5,
      openingStock: 25
    });
    const tapal = await saveOfflineProduct({
      name: 'Tapal Danedar 900g',
      unit: 'Pack',
      purchaseCost: 1350,
      salePrice: 1500,
      minimumStock: 10,
      openingStock: 60
    });

    // 2. Restock at different prices -> verify weighted-average cost
    await recordOfflineStock({ productId: sooper.id, quantity: 50, purchaseCost: 1300, date: today });
    await recordOfflineStock({ productId: surf.id, quantity: 60, purchaseCost: 560, date: today });

    const sooperLocal = await offlineDb.products.get(sooper.id);
    const surfLocal = await offlineDb.products.get(surf.id);
    assert.equal(sooperLocal?.current_stock, 100);
    assert.equal(sooperLocal?.average_cost, 1250);
    assert.equal(sooperLocal?.purchase_cost, 1250);
    assert.equal(surfLocal?.current_stock, 160);
    assert.equal(surfLocal?.average_cost, 535);
    assert.equal(surfLocal?.purchase_cost, 535);

    // 3. Edit Product + Edit Current Stock (client-requested feature)
    await saveOfflineProduct({
      id: eclairs.id,
      name: 'Candyland Eclairs Jar',
      unit: 'Jar',
      purchaseCost: 450,
      salePrice: 560,
      minimumStock: 8,
      openingStock: 0,
      active: true
    });
    await recordLocalAction('ADJUST_STOCK', {
      productId: eclairs.id,
      type: 'PHYSICAL',
      quantity: null,
      physicalCount: 35,
      reason: 'Manual stock correction',
      date: today
    });
    assert.equal((await offlineDb.products.get(eclairs.id))?.current_stock, 35);
    assert.equal((await offlineDb.products.get(eclairs.id))?.sale_price, 560);

    // 4. Oversell guard check
    await assert.rejects(
      () => createOfflineSale({ items: [{ productId: sooper.id, quantity: 101 }] }),
      /Insufficient stock/
    );

    // 5. Wholesale Sales Bills
    const bill1 = await createOfflineSale({
      customerName: 'Lahore General Store',
      customerPhone: '03001234567',
      items: [
        { productId: sooper.id, quantity: 20, unitPrice: 1350 }, // 27,000 (cost 25,000)
        { productId: surf.id, quantity: 30, unitPrice: 600 },    // 18,000 (cost 16,050)
        { productId: lux.id, quantity: 10, unitPrice: 1100 }     // 11,000 (cost 9,600)
      ]
    });
    assert.equal(bill1.sale.total, 56000);
    assert.equal(bill1.sale.original_profit, 5350);

    const bill2 = await createOfflineSale({
      customerName: 'Al-Madina Mart',
      customerPhone: '03219876543',
      items: [
        { productId: dalda.id, quantity: 15, unitPrice: 2750 },  // 41,250 (cost 37,500)
        { productId: tapal.id, quantity: 25, unitPrice: 1500 },  // 37,500 (cost 33,750)
        { productId: eclairs.id, quantity: 10, unitPrice: 560 }  // 5,600  (cost 4,500)
      ]
    });
    assert.equal(bill2.sale.total, 84350);
    assert.equal(bill2.sale.original_profit, 8600);

    // 6. Customer Returns (1 Saleable/Restocked, 1 Damaged/Not Restocked)
    const ret1 = await createOfflineReturn({
      saleId: bill1.sale.id,
      date: today,
      reason: 'Extra cartons returned',
      items: [{ productId: surf.id, quantity: 4, restock: true }]
    });
    // Refund = 4 * 600 = 2400; Cost restocked = 4 * 535 = 2140; Profit reversed = 260
    assert.equal(ret1.returnRow.refund_total, 2400);
    assert.equal(ret1.returnRow.profit_reversed, 260);
    assert.equal((await offlineDb.products.get(surf.id))?.current_stock, 134); // 160 - 30 + 4

    const ret2 = await createOfflineReturn({
      saleId: bill2.sale.id,
      date: today,
      reason: 'Leaking tins',
      items: [{ productId: dalda.id, quantity: 2, restock: false }]
    });
    // Refund = 2 * 2750 = 5500; Not restocked -> cost restocked = 0; Profit reversed = 5500
    assert.equal(ret2.returnRow.refund_total, 5500);
    assert.equal(ret2.returnRow.profit_reversed, 5500);
    assert.equal((await offlineDb.products.get(dalda.id))?.current_stock, 10); // 25 - 15 (not restocked)

    // 7. Money Ledger (Loans Given / Taken & Repayments)
    await recordLocalAction('CREATE_LOAN', {
      person: 'Haji Bashir Kiryana',
      type: 'GIVEN',
      amount: 25000,
      date: today
    });
    const givenLoan = ((await offlineDb.settings.get('cloud_loans'))?.value as Loan[]).find(
      (l) => l.person_name === 'Haji Bashir Kiryana'
    )!;
    await recordLocalAction('SETTLE_LOAN', { loanId: givenLoan.id, amount: 10000, date: today });

    await recordLocalAction('CREATE_LOAN', {
      person: 'Karachi Soap Distributors',
      type: 'TAKEN',
      amount: 40000,
      date: today
    });
    const takenLoan = ((await offlineDb.settings.get('cloud_loans'))?.value as Loan[]).find(
      (l) => l.person_name === 'Karachi Soap Distributors'
    )!;
    await recordLocalAction('SETTLE_LOAN', { loanId: takenLoan.id, amount: 15000, date: today });

    // 8. Verify Local Trading Totals
    const localTotals = tradingTotals(
      [
        { total: 56000, cost: 50650 },
        { total: 84350, cost: 75750 }
      ],
      [
        { refund: 2400, costRestocked: 2140 },
        { refund: 5500, costRestocked: 0 }
      ]
    );
    assert.equal(localTotals.grossSales, 140350);
    assert.equal(localTotals.refunds, 7900);
    assert.equal(localTotals.netSales, 132450);
    assert.equal(localTotals.cogs, 124260); // (50650 + 75750) - 2140
    assert.equal(localTotals.profit, 8190); // (5350 + 8600) - (260 + 5500)

    // 9. Sync ALL queued operations to real PostgreSQL
    const queue = await syncEngine.getQueueItems();
    assert.ok(queue.length >= 15);
    for (const op of queue) {
      await pg.query('select public.sync_shop_operation($1,$2,$3)', [
        op.operation_id,
        op.operation_type,
        JSON.stringify(op.payload)
      ]);
      await offlineDb.sync_queue.update(op.id, { status: 'SYNCED' });
    }

    // 10. Simulate Machine B (fresh browser/PC) fetching complete cloud snapshot
    await syncEngine.clearLocalDatabase();
    assert.equal(await offlineDb.products.count(), 0);
    assert.equal(await offlineDb.sales.count(), 0);

    const cloud = (
      await pg.query<{ value: CloudSnapshot }>('select public.shop_snapshot() as value')
    ).rows[0].value;
    assert.equal(await applyCloudSnapshot(cloud, owner), true);

    // 11. Verify Machine B has exact parity with Machine A
    const m2Products = await offlineDb.products.toArray();
    assert.equal(m2Products.length, 6);
    const m2Surf = m2Products.find((p) => p.id === surf.id)!;
    assert.equal(m2Surf.current_stock, 134);
    assert.equal(m2Surf.average_cost, 535);
    assert.equal(m2Surf.purchase_cost, 535);

    const m2Eclairs = m2Products.find((p) => p.id === eclairs.id)!;
    assert.equal(m2Eclairs.current_stock, 25); // 35 after correction - 10 sold
    assert.equal(m2Eclairs.sale_price, 560);

    const m2Dalda = m2Products.find((p) => p.id === dalda.id)!;
    assert.equal(m2Dalda.current_stock, 10);

    const m2StockValue = roundMoney(
      m2Products.reduce((sum, p) => sum + p.current_stock * p.average_cost, 0)
    );
    // Expected stock valuation:
    // Sooper: 80 * 1250 = 100,000
    // Eclairs: 25 * 450 = 11,250
    // Surf: 134 * 535 = 71,690
    // Lux: 20 * 960 = 19,200
    // Dalda: 10 * 2500 = 25,000
    // Tapal: 35 * 1350 = 47,250
    // Total = 274,390
    assert.equal(m2StockValue, 274390);

    const m2Loans = (await offlineDb.settings.get('cloud_loans'))?.value as Loan[];
    assert.equal(m2Loans.find((l) => l.person_name === 'Haji Bashir Kiryana')?.remaining_amount, 15000);
    assert.equal(m2Loans.find((l) => l.person_name === 'Karachi Soap Distributors')?.remaining_amount, 25000);

    console.log('Pakistani Wholesale QA Summary:', {
      products: m2Products.length,
      stockValuation: m2StockValue,
      ...localTotals,
      receivable: 15000,
      payable: 25000
    });
  } finally {
    await pg.close();
  }
});
